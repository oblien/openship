import "../jobs/_env";
import { Hono } from "hono";
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, repos, schema } from "@repo/db";
import { OpenshipClient } from "@repo/sdk/client";
import { createShip } from "@repo/sdk/native";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { drainBackgroundWork } from "@repo/platform/engine/lib/background-work";
import { env } from "@repo/platform/engine/config/env";
import { assertClusterManagementAvailable } from "@repo/platform/engine/lib/cluster-access";
import { requireClusterDeploymentTarget } from "@repo/platform/engine/lib/cluster-deployment-target";
import { resolveEffectiveTarget } from "@repo/platform/engine/lib/deployment-runtime";
import { managementNamespace } from "@repo/platform/engine/modules/billing/management.service";
import { serverManagementRoutes } from "../../../src/modules/system/server-management.routes";
import { runComputeRecovery } from "@repo/platform/engine/modules/compute/destinations";
import * as localHost from "@repo/platform/engine/lib/startup/self-server";
import * as capacity from "@repo/platform/engine/lib/host-capacity";
import * as geo from "@repo/platform/engine/lib/geo-ip";
import { UNKNOWN_CAPACITY } from "@repo/core";
import { decodeCredentialSecrets, writeCredentialSecrets } from "@repo/platform/engine/modules/credentials/credential.service";
import { removeCredential as disconnectDns } from "@repo/platform/engine/modules/dns/dns-credential.service";
import { seedProject } from "../../helpers/seed";
import { seedOwner } from "../jobs/_harness";
import { connectedServerRoutes } from "../../../src/modules/system/connected-server.routes";
import { computeDestinationRoutes } from "../../../src/modules/system/compute-destination.routes";
import { credentialRoutes } from "../../../src/modules/credentials/credential.routes";
import { dnsRoutes } from "../../../src/modules/dns/dns.routes";
import { healthRoutes } from "../../../src/modules/health/health.routes";
import { serverResourceRoutes } from "../../../src/modules/system/server-resource.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { CostExplorerClient } from "@aws-sdk/client-cost-explorer";
import { InvoicingClient } from "@aws-sdk/client-invoicing";
import { providerBillingRoutes } from "../../../src/modules/billing/provider-billing.routes";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { EC2Client } from "@aws-sdk/client-ec2";
import { SSMClient } from "@aws-sdk/client-ssm";
import { AWS_ADMINISTRATOR_POLICY_ARN } from "@repo/core";
import { IAMClient } from "@aws-sdk/client-iam";
import { STSClient } from "@aws-sdk/client-sts";
import ssh2 from "ssh2";
import { listenForComputeSsh } from "../../helpers/compute-ssh";
import { googleComputeFixture } from "../../helpers/google-compute";
import { resolvePlatformConfig } from "@repo/platform/engine/lib/platform-config";
import { initPlatform, resetPlatform, resolveLocalDockerSocketPath } from "@repo/adapters";

const app = new Hono()
  .onError(handleApiError)
  .route("/api/billing", providerBillingRoutes)
  .route("/api/health", healthRoutes)
  .route("/api/credentials", credentialRoutes)
  .route("/api/dns", dnsRoutes)
  .route("/api/system", computeDestinationRoutes)
  .route("/api/system", serverResourceRoutes)
  .route("/api/system", connectedServerRoutes)
  .route("/api/system", serverManagementRoutes);
// ssh2 may strip a leading zero from an Ed25519 seed during generation.
// Check the test server can read the synthetic key before booting a fixture.
function fixtureHostKey() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const pair = ssh2.utils.generateKeyPairSync("ed25519");
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair;
  }
  throw new Error("Could not generate an SSH host key for the fixture");
}

async function actor() {
  const owner = await seedOwner();
  const remote = new OpenshipClient({
    baseUrl: "http://openship.test",
    token: owner.token,
    organizationId: owner.orgId,
    fetch: ((url, init) => app.request(String(url), init)) as typeof fetch,
  });
  const user = (await repos.user.findById(owner.userId))!;
  const native = await createShip({
    platform: getPlatformKernel(),
    identity: { resolve: async () => ({ user, sessionId: "test" }) },
  }).scope({ identity: "verified", organizationId: owner.orgId });
  return { ...owner, remote, native };
}
async function verifyHostedCluster(
  owner: Awaited<ReturnType<typeof actor>>,
  other: Awaited<ReturnType<typeof actor>>,
  serverId: string,
) {
  const previous = env.CLOUD_MODE;
  env.CLOUD_MODE = true;
  try {
    const { orgId } = owner;
    expect(await owner.remote.servers.networkCapabilities()).toMatchObject({
      available: true,
      serverIds: [serverId],
    });
    expect(await other.native.servers.networkCapabilities()).toMatchObject({
      available: false,
      serverIds: [],
    });
    await expect(assertClusterManagementAvailable(other.orgId, [serverId])).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
    });
    const [unmanaged] = await db
      .insert(schema.servers)
      .values({ organizationId: orgId, name: "Unmanaged", sshHost: "192.0.2.9" })
      .returning();
    await expect(
      assertClusterManagementAvailable(orgId, [serverId, unmanaged.id]),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });

    const cluster = await repos.computeCluster.connectSwarm(orgId, {
      name: "Hosted fixture",
      requestId: crypto.randomUUID(),
      inputHash: crypto.randomUUID(),
      clusterUid: crypto.randomUUID(),
      manager: {
        serverId,
        name: "Host",
        address: "192.0.2.1",
        privateIp: "",
        nodeName: "node-a",
        role: "server",
        hostIdentity: "fixture-host",
        interfaceName: null,
        installed: false,
        ready: true,
        steps: [],
        logs: [],
      },
    });
    await repos.managementBilling.ensure(orgId, managementNamespace(orgId));
    await repos.managementBilling.update(orgId, { checkedAt: new Date(), verified: null });
    await expect(requireClusterDeploymentTarget(orgId, cluster.id)).rejects.toMatchObject({
      code: "MANAGEMENT_PLAN_REQUIRED",
    });
    await repos.managementBilling.update(orgId, {
      verified: {
        servers: 2,
        baseIncluded: false,
        priceCents: 2000,
        periodEnd: new Date(Date.now() + 86_400_000).toISOString(),
        cancelAtPeriodEnd: false,
        status: "active",
      },
    });
    const { runtime } = await requireClusterDeploymentTarget(orgId, cluster.id);
    const snapshot = {
      deployTarget: "cluster" as const,
      clusterId: cluster.id,
      clusterRuntimeId: runtime.id,
      clusterProjectId: "project",
    };
    expect(resolveEffectiveTarget("cloud", snapshot)).toBe("cluster");
    expect(() =>
      resolveEffectiveTarget("cloud", { ...snapshot, managedWorkspaceId: "space" }),
    ).toThrow();
    expect(() =>
      resolveEffectiveTarget("cloud", { ...snapshot, clusterRuntimeId: undefined }),
    ).toThrow();
    await expect(requireClusterDeploymentTarget(other.orgId, cluster.id)).rejects.toThrow();
    await repos.computeCluster.remove(orgId, cluster.id, cluster.revision);
    await db.delete(schema.servers).where(eq(schema.servers.id, unmanaged.id));
  } finally {
    env.CLOUD_MODE = previous;
  }
}

async function recover(id: string) {
  await drainBackgroundWork();
  await db
    .update(schema.computeDestination)
    .set({ retryAt: new Date(0) })
    .where(eq(schema.computeDestination.id, id));
  await runComputeRecovery();
}
const cf = (result: unknown, status = 200) =>
  Response.json({ success: status < 300, result, errors: [] }, { status });
afterEach(async () => {
  await drainBackgroundWork();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("cloud account destinations over authenticated HTTP and native operations", () => {
  beforeAll(async () => {
    if (process.env.RUN_DOCKER_E2E === "1") {
      await initPlatform(resolvePlatformConfig());
      await (await import("../../helpers/compute-workload")).prepareComputeWorkloadImage();
    }
  });
  afterAll(() => {
    if (process.env.RUN_DOCKER_E2E === "1") resetPlatform();
  });
  it("recovers a Google VM, verifies SSH, registers the normal server and reconciles its lifecycle", async () => {
    const a = await actor(),
      other = await actor();
    vi.stubEnv("OPENSHIP_COMPUTE_MANAGEMENT_IP", "9.9.9.9");
    vi.spyOn(localHost, "ensureLocalServer").mockResolvedValue(null);
    vi.spyOn(capacity, "getHostCapacity").mockResolvedValue(UNKNOWN_CAPACITY);
    vi.spyOn(geo, "primeGeo").mockResolvedValue(undefined);
    const ip = "8.8.4.4",
      host = fixtureHostKey();
    const google = googleComputeFixture(ip, host.public);
    let accepts = 0;
    const closeSsh = await listenForComputeSsh(
      ip,
      host.private,
      () => google.state.loginKey,
      () => {
        accepts++;
      },
    );
    try {
      const connect = (administratorAccess: string) => a.remote.credentials.create({
        provider: "gcp-compute",
        name: "Engineering",
        values: { projectId: google.project, serviceAccountKey: google.serviceAccountKey, administratorAccess },
      });
      await expect(connect("on")).rejects.toThrow(/Owner/);
      const scoped = await connect("off");
      await expect(a.remote.credentials.update(scoped.id, { values: { administratorAccess: "on" } })).rejects.toThrow(/Owner/);
      expect((await a.remote.credentials.list()).find(row => row.id === scoped.id)?.publicFields.administratorAccess).toBe("off");
      await a.remote.credentials.remove(scoped.id);
      google.state.projectOwner = true;
      await expect(connect("off")).rejects.toThrow(/Limited access/);
      const credential = await connect("on");
      expect(credential.publicFields.administratorAccess).toBe("on");
      expect(credential.publicFields.email).toBe(JSON.parse(google.serviceAccountKey).client_email);
      expect(JSON.stringify(credential)).not.toContain("PRIVATE KEY");
      const query = {
        provider: "gcp" as const,
        credentialId: credential.id,
        region: "us-central1",
      };
      await expect(other.remote.providers.listComputeMachines(query)).rejects.toThrow();
      expect((await a.remote.providers.listComputeSizes(query)).map((s) => s.id)).toEqual([
        "e2-medium",
        "e2-standard-2",
      ]);
      expect((await a.native.providers.listComputeMachines(query)).machines).toMatchObject([
        { name: "production", sshHost: ip },
      ]);
      const input = {
        requestId: crypto.randomUUID(),
        credentialId: credential.id,
        name: "GCE server",
        region: query.region,
        size: "e2-medium",
        diskGiB: 50,
      };
      google.state.osLogin = true;
      await expect(a.remote.providers.createComputeDestination(input)).rejects.toThrow();
      expect(google.items.size).toBe(0);
      google.state.osLogin = false;
      const { id } = await a.remote.providers.createComputeDestination(input);
      const get = async () => (await repos.computeDestination.get(a.orgId, id))!;
      async function until(predicate: (row: Awaited<ReturnType<typeof get>>) => boolean) {
        for (let i = 0; i < 20; i++) {
          await recover(id);
          const row = await get();
          expect(row.state, row.error ?? "background operation").not.toBe("failed");
          if (predicate(row)) return row;
        }
        throw new Error("Google fixture never reached the requested state");
      }
      await until((row) => row.provisionStep === "booting");
      expect((await get()).serverId).toBeNull();
      google.state.bootReady = true;
      const ready = await until((row) => row.state === "ready");
      expect((await a.remote.providers.createComputeDestination(input)).id).toBe(id);
      expect(google.state.creates).toBe(1);
      const server = await repos.server.getInOrganization(ready.serverId!, a.orgId);
      expect(server?.sshHostKey).toBe(host.public.split(" ")[1]);
      expect(server?.sshPrivateKey).toMatch(/^enc1:/);
      expect((await a.remote.servers.get(ready.serverId!)).cloudResource).toMatchObject({
        provider: "gcp",
        destinationId: id,
      });
      const ref = { destinationId: id };
      const read = () => a.remote.providers.getComputeMachine(ref);
      await expect(other.remote.providers.getComputeMachine(ref)).rejects.toThrow();
      for (const power of ["stop", "start"] as const) {
        await a.remote.providers.setComputePower({
          ...ref,
          revision: (await get()).revision,
          power,
        });
        await until((row) => row.state === "ready");
        expect((await read()).machine?.state).toBe(power === "stop" ? "stopped" : "running");
      }
      for (const size of ["e2-standard-2", "e2-medium"]) {
        await a.native.providers.resizeComputeDestination({
          ...ref,
          revision: (await get()).revision,
          size,
          ports: [],
        });
        await until((row) => row.state === "ready");
        expect((await read()).machine?.size).toBe(size);
      }
      expect(accepts).toBeGreaterThanOrEqual(3);
      const vm = [...google.items.entries()].find(([key]) => key.includes("/instances/"))![1];
      const originalId = vm.id;
      vm.id = "456";
      await expect(read()).rejects.toThrow();
      vm.id = originalId;
      await a.remote.providers.removeComputeDestination({
        ...ref,
        revision: (await get()).revision,
      });
      await until((row) => row.state === "deleted");
      expect(google.items.size).toBe(0);
      expect(await repos.server.getInOrganization(ready.serverId!, a.orgId)).toBeUndefined();
      expect(await a.remote.providers.listComputeDestinations()).toEqual([]);
      const interrupted = await a.remote.providers.createComputeDestination({
        ...input,
        requestId: crypto.randomUUID(),
      });
      await recover(interrupted.id);
      const creating = (await a.remote.providers.listComputeDestinations())[0];
      expect(creating).toMatchObject({ id: interrupted.id, state: "creating", canRemove: true });
      await a.native.providers.removeComputeDestination({
        destinationId: interrupted.id,
        revision: creating.revision,
      });
      for (
        let pass = 0;
        pass < 12 && (await a.native.providers.listComputeDestinations()).length;
        pass++
      )
        await recover(interrupted.id);
      expect(await a.remote.providers.listComputeDestinations()).toEqual([]);
      expect(google.items.size).toBe(0);
      expect(google.state.creates).toBe(1);
        google.state.denyVm = true;
        const denied = await a.remote.providers.createComputeDestination({
          ...input,
          requestId: crypto.randomUUID(),
        });
        for (let pass = 0; pass < 12; pass++) {
          await recover(denied.id);
          if ((await repos.computeDestination.get(a.orgId, denied.id))?.state === "failed") break;
        }
        const [failed] = await a.remote.providers.listComputeDestinations();
        expect(failed).toMatchObject({
          id: denied.id,
          state: "failed",
          error: expect.stringContaining("quota"),
          canRemove: true,
        });
        await a.remote.providers.removeComputeDestination({
          destinationId: denied.id,
          revision: failed.revision,
        });
        for (
          let pass = 0;
          pass < 12 && (await a.native.providers.listComputeDestinations()).length;
          pass++
        )
          await recover(denied.id);
        expect(google.items.size).toBe(0);
        expect(await a.remote.providers.listComputeDestinations()).toEqual([]);
    } finally {
      await closeSsh();
    }
  }, 90_000);
  it("imports scoped AWS spend only with consent, coalesces two roles and keeps workspace history after disconnect", async () => {
    const owner = await actor(),
      other = await actor();
    const month = new Date().toISOString().slice(0, 7);
    const account = "111122223333";
    vi.spyOn(EC2Client.prototype, "send").mockResolvedValue({ InstanceTypeOfferings: [] });
    vi.spyOn(STSClient.prototype, "send").mockResolvedValue({
      Credentials: { AccessKeyId: "temporary", SecretAccessKey: "secret", SessionToken: "session" },
    });
    const cost = vi
      .spyOn(CostExplorerClient.prototype, "send")
      .mockImplementation(async (command: any) => {
        expect(command.input.Filter.Dimensions).toEqual({
          Key: "LINKED_ACCOUNT",
          Values: [account],
        });
        return {
          ResultsByTime: [
            { Estimated: true, Total: { UnblendedCost: { Amount: "1.234", Unit: "USD" } } },
          ],
        };
      });
    const invoice = {
      InvoiceId: "inv-one",
      AccountId: account,
      BillSourceAccounts: [account],
      BillSourceAccountsTotalCount: 1,
      IssuedDate: new Date(),
      PaymentCurrencyAmount: { TotalAmount: "2.50", CurrencyCode: "USD" },
    };
    const invoices = vi
      .spyOn(InvoicingClient.prototype, "send")
      .mockImplementation(async (command: any) => {
        expect(command.input.Selector.Value).toBe(account);
        return {
          InvoiceSummaries: [
            invoice,
            invoice,
            { ...invoice, InvoiceId: "payer", BillSourceAccountsTotalCount: 2 },
            { ...invoice, InvoiceId: "another", AccountId: "222233334444" },
          ],
        };
      });
    const connect = (name: string, enabled: boolean) =>
      owner.remote.credentials.create({
        provider: "aws-compute",
        name,
        values: {
          readBilling: enabled ? "on" : "off",
          roleArn: "arn:aws:iam::" + account + ":role/" + name,
          accessKeyId: "fixture",
          secretAccessKey: "fixture-secret",
        },
      });
    const off = await connect("off", false);
    await expect(
      owner.remote.billing.importProviderBilling({ month, credentialId: off.id }),
    ).rejects.toThrow(/Enable provider billing/);
    expect(cost).not.toHaveBeenCalled();
    const first = await connect("first", true),
      second = await connect("second", true);
    await expect(
      other.remote.billing.importProviderBilling({ month, credentialId: first.id }),
    ).rejects.toThrow();
    expect(cost).not.toHaveBeenCalled();
    await Promise.all(
      [first, second].map((c) =>
        owner.remote.billing.importProviderBilling({ month, credentialId: c.id }),
      ),
    );
    const reports = await owner.native.billing.listProviderBilling({ month });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      scope: account,
      charges: [{ amount: "1.234", currency: "USD" }],
      provisional: true,
      invoices: [{ id: "inv-one" }],
    });
    expect(await other.remote.billing.listProviderBilling({ month })).toEqual([]);
    invoices.mockRejectedValueOnce(
      Object.assign(new Error("private upstream details"), { name: "AccessDeniedException" }),
    );
    expect(
      await owner.native.billing.importProviderBilling({ month, credentialId: first.id }),
    ).toMatchObject({ invoiceAccess: "permission", invoices: [{ id: "inv-one" }] });
    cost.mockImplementationOnce(async () => {
      await owner.remote.credentials.update(first.id, { values: { readBilling: "off" } });
      return { ResultsByTime: [] };
    });
    await expect(
      owner.native.billing.importProviderBilling({ month, credentialId: first.id }),
    ).rejects.toThrow(/changed during import/);
    expect((await owner.native.billing.listProviderBilling({ month }))[0]?.charges).toEqual(
      reports[0]!.charges,
    );
    await owner.remote.credentials.remove(first.id);
    await owner.remote.credentials.remove(second.id);
    expect(await owner.remote.billing.listProviderBilling({ month })).toHaveLength(1);
    await db
      .update(schema.member)
      .set({ role: "member" })
      .where(eq(schema.member.userId, owner.userId));
    await expect(
      owner.native.billing.importProviderBilling({ month, credentialId: off.id }),
    ).rejects.toThrow();
    expect((await app.request("/api/billing/provider-reports?month=" + month)).status).toBe(401);
  });

  it("shows the configured AWS principal and a distinct trust condition for each organization", async () => {
    const principal = "arn:aws:iam::111122223333:role/OpenShipProvisioner";
    const previous = env.OPENSHIP_AWS_PROVISIONER_ROLE_ARN;
    env.OPENSHIP_AWS_PROVISIONER_ROLE_ARN = principal;
    try {
      const [owner, other] = await Promise.all([actor(), actor()]);
      const setup = async (client: OpenshipClient) =>
        (await client.credentials.listProviders()).find((p) => p.id === "aws-compute");
      const [first, second] = await Promise.all([setup(owner.remote), setup(other.remote)]);
      expect(first?.awsTrust?.principalArn).toBe(principal);
      expect(first?.fields.filter((field) => field.permission)).toEqual([
        expect.objectContaining({ key: "administratorAccess", fullAccessValue: "on" }),
        expect.objectContaining({ key: "manageDns", fullAccessValue: "on" }),
        expect.objectContaining({ key: "readBilling", fullAccessValue: "on" }),
      ]);
      expect(first?.awsTrust?.externalId).toMatch(/^openship-[a-f0-9]{64}$/);
      expect(second?.awsTrust?.externalId).not.toBe(first?.awsTrust?.externalId);
      expect(first?.fields.find((f) => f.key === "roleArn")?.help).toContain(
        first!.awsTrust!.externalId,
      );
    } finally {
      env.OPENSHIP_AWS_PROVISIONER_ROLE_ARN = previous;
    }
  });
  it("rotates one AWS identity at a time, preserves it on edits and verifies explicit controller selection", async () => {
    const { remote, orgId } = await actor();
    const aws = (await remote.credentials.listProviders()).find(p => p.id === "aws-compute")!;
    const sts = vi.spyOn(STSClient.prototype, "send").mockImplementation(async (cmd: any) => {
      if (cmd.input.ExternalId !== aws.awsTrust!.externalId)
        throw Object.assign(new Error(), { name: "AccessDenied" });
      return { Credentials: { AccessKeyId: "assumed", SecretAccessKey: "assumed-secret", SessionToken: "assumed-token" } };
    });
    vi.spyOn(EC2Client.prototype, "send").mockResolvedValue({ InstanceTypeOfferings: [] });
    const source = { accessKeyId: "old", secretAccessKey: "old-secret", sessionToken: "old-session" };
    const saved = await remote.credentials.create({
      provider: "aws-compute", name: "Temporary", values: { roleArn: "arn:aws:iam::111122223333:role/OpenShip", ...source },
    });
    const stored = async () => (await repos.credential.findById(orgId, saved.id))!;
    expect((await stored()).secretsEnc).toMatch(/^enc1:/);
    expect((await stored()).secretsEnc).not.toContain(source.sessionToken);
    expect(JSON.stringify(saved)).not.toContain(source.secretAccessKey);
    await remote.credentials.update(saved.id, { name: "Renamed", values: { accessKeyId: "", secretAccessKey: "" } });
    expect(decodeCredentialSecrets(await stored())).toEqual(source);
    for (const values of [{ accessKeyId: "new" }, { secretAccessKey: "new-secret" }, { sessionToken: "new-session" }])
      await expect(remote.credentials.update(saved.id, { values })).rejects.toThrow(/enter both/);
    expect(decodeCredentialSecrets(await stored())).toEqual(source);
    const replacement = { accessKeyId: "new", secretAccessKey: "new-secret" };
    await remote.credentials.update(saved.id, { values: replacement });
    expect(decodeCredentialSecrets(await stored())).toEqual(replacement);
    await expect(remote.credentials.update(saved.id, { useControllerIdentity: true, values: replacement })).rejects.toThrow(/controller identity/);
    sts.mockRejectedValueOnce(Object.assign(new Error(), { name: "AccessDenied" }));
    await expect(remote.credentials.update(saved.id, { useControllerIdentity: true, values: { readBilling: "off" } })).rejects.toThrow();
    expect(decodeCredentialSecrets(await stored())).toEqual(replacement);
    await remote.credentials.update(saved.id, { useControllerIdentity: true });
    expect(decodeCredentialSecrets(await stored())).toEqual({});
  });

  it("disconnects DNS independently of R2 and retains the account while a hosted record needs cleanup", async () => {
    const { remote, orgId } = await actor();
    const create = (name: string) => repos.credential.create({
      organizationId: orgId, name, provider: "cloudflare", status: "active",
      publicFields: { accountId: "a".repeat(32), manageDns: "on", verifyR2: "on" },
      secretsEnc: writeCredentialSecrets({ apiToken: "r2-fixture" }),
    });
    const first = await create("R2 and DNS");
    await disconnectDns(orgId, first.id);
    const kept = (await repos.credential.findById(orgId, first.id))!;
    expect(kept.publicFields).toMatchObject({ verifyR2: "on", manageDns: "off" });
    expect(kept.secretsEnc).toBe(first.secretsEnc);
    const second = await create("In use");
    const project = await seedProject(orgId);
    await repos.domain.saveHostedDnsRecord({
      organizationId: orgId, projectId: project.id, credentialId: second.id, hostname: "site.example.org",
      zoneName: "example.org", zoneId: "zone", recordId: "record", provider: "cloudflare", target: "distribution.example.org",
    });
    await expect(disconnectDns(orgId, second.id)).rejects.toThrow(/hosted domains/);
    await expect(remote.credentials.remove(second.id)).rejects.toThrow(/hosted domains/);
    await expect(remote.credentials.update(second.id, { values: { accountId: "b".repeat(32) } })).rejects.toThrow(/hosted domains/);
    await remote.credentials.remove(first.id);
    expect((await remote.credentials.get(second.id)).publicFields.manageDns).toBe("on");
  });

  it("verifies the actual administrator attachment before saving either access mode", async () => {
    const { remote } = await actor();
    const provider = (await remote.credentials.listProviders()).find(p => p.id === "aws-compute")!;
    const externalId = provider.awsTrust!.externalId;
    const roleArn = "arn:aws:iam::111122223333:role/platform/OpenShip";
    const sts = vi.spyOn(STSClient.prototype, "send").mockImplementation(async (cmd: any) => {
      expect(cmd.input.RoleArn).toBe(roleArn);
      if (cmd.input.ExternalId !== externalId) throw Object.assign(new Error(), { name: "AccessDenied" });
      return { Credentials: { AccessKeyId: "temp", SecretAccessKey: "temp-secret", SessionToken: "token" } };
    });
    let attached = false;
    vi.spyOn(IAMClient.prototype, "send").mockImplementation(async (cmd: any) => {
      expect(cmd.input.RoleName).toBe("OpenShip");
      if (!cmd.input.Marker) return { AttachedPolicies: [], Marker: "second", IsTruncated: true };
      return { AttachedPolicies: attached ? [{ PolicyArn: AWS_ADMINISTRATOR_POLICY_ARN }] : [] };
    });
    const ec2 = vi.spyOn(EC2Client.prototype, "send").mockResolvedValue({ InstanceTypeOfferings: [] });
    const connect = () => remote.credentials.create({ provider: "aws-compute", name: "Administrator",
      values: { roleArn, administratorAccess: "on", accessKeyId: "fixture", secretAccessKey: "fixture" } });
    await expect(connect()).rejects.toThrow(/Attach the AWS AdministratorAccess/);
    expect(await remote.credentials.list()).toHaveLength(0);
    attached = true;
    const saved = await connect();
    expect(saved.publicFields.administratorAccess).toBe("on");
    expect(ec2).not.toHaveBeenCalled();
    expect(sts.mock.calls.some(([cmd]: any[]) => cmd.input.ExternalId !== externalId)).toBe(true);
    const change = (access: string) => remote.credentials.update(saved.id, { values: { administratorAccess: access, readBilling: "off" } });
    await expect(change("off")).rejects.toThrow(/Detach the AWS AdministratorAccess/);
    expect((await remote.credentials.list())[0].publicFields.administratorAccess).toBe("on");
    attached = false;
    expect((await change("off")).publicFields.administratorAccess).toBe("off");
    await expect(change("on")).rejects.toThrow(/Attach the AWS AdministratorAccess/);
    expect((await remote.credentials.list())[0].publicFields.administratorAccess).toBe("off");
  });

  it("returns actionable AWS verification failures without storing credentials or exposing AWS error bodies", async () => {
    const owner = await actor();
    const create = (values: Record<string, string> = {}) =>
      owner.remote.credentials.create({
        name: "AWS sandbox",
        provider: "aws-compute",
        values: { roleArn: "arn:aws:iam::123456789012:role/OpenShip", ...values },
      });
    const sts = vi.spyOn(STSClient.prototype, "send");
    await expect(create({ roleArn: "invalid" })).rejects.toThrow(/deployment role ARN/);
    await expect(create({ accessKeyId: "incomplete" })).rejects.toThrow(/enter both/);
    expect(sts).not.toHaveBeenCalled();
    for (const [name, expected] of [
      ["CredentialsProviderError", /could not load credentials|paste the workspace credentials/],
      ["ExpiredToken", /session has expired/],
      ["InvalidClientTokenId", /rejected the source credentials/],
      ["SignatureDoesNotMatch", /rejected the source credentials/],
      ["AccessDenied", /denied sts:AssumeRole/],
      ["UnexpectedError", /could not complete AWS role verification/],
    ] as const) {
      sts.mockRejectedValueOnce(Object.assign(new Error("sensitive-upstream-detail"), { name }));
      const result = create();
      await expect(result).rejects.toThrow(expected);
      await expect(result).rejects.not.toThrow(/sensitive-upstream-detail/);
    }
    expect((await owner.remote.credentials.list()).some((row) => row.name === "AWS sandbox")).toBe(
      false,
    );
  });

  it("recovers a rolled-back creation after the page closes and preserves its error without registering a server", async () => {
    const owner = await actor();
    vi.stubEnv("OPENSHIP_COMPUTE_MANAGEMENT_IP", "9.9.9.9");
    vi.spyOn(STSClient.prototype, "send").mockResolvedValue({
      Credentials: {
        AccessKeyId: "temp",
        SecretAccessKey: "temp-secret",
        SessionToken: "token",
      },
    });
    const offerings = vi.spyOn(EC2Client.prototype, "send");
    const connect = () => owner.remote.credentials.create({
      name: "AWS",
      provider: "aws-compute",
      values: {
        roleArn: "arn:aws:iam::111122223333:role/OpenShip",
        defaultRegion: "eu-west-1",
        accessKeyId: "fixture",
        secretAccessKey: "fixture-secret",
      },
    });
    offerings.mockRejectedValueOnce(Object.assign(new Error("sensitive details"), { name: "UnauthorizedOperation" }));
    await expect(connect()).rejects.toThrow(/ec2:DescribeInstanceTypeOfferings/);
    expect(await owner.remote.credentials.list()).toEqual([]);
    offerings.mockResolvedValueOnce({ InstanceTypeOfferings: [] });
    const cred = await connect();
    expect(await offerings.mock.contexts[1].config.region()).toBe("eu-west-1");
    offerings.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "UnauthorizedOperation" }));
    await expect(owner.remote.credentials.verify(cred.id)).rejects.toThrow(/ec2:DescribeInstanceTypeOfferings/);
    expect((await owner.remote.credentials.list()).find(row => row.id === cred.id)?.status).toBe("active");
    offerings.mockClear().mockRejectedValueOnce(
        Object.assign(new Error("private provider details"), { name: "UnauthorizedOperation" }),
      )
      .mockResolvedValue({ InstanceTypeOfferings: [{ Location: "us-east-1b" }] });
    vi.spyOn(SSMClient.prototype, "send").mockResolvedValue({ Parameter: { Value: "ami-a1234" } });
    let stackId = "arn:aws:cloudformation:us-east-1:111122223333:stack/os-fixture/123";
    let status: string | undefined;
    let tags: { Key: string; Value: string }[] = [];
    let creates = 0;
    vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (cmd: any) => {
      switch (cmd.constructor.name) {
        case "DescribeStacksCommand":
          return { Stacks: status ? [{ StackId: stackId, Tags: tags, StackStatus: status }] : [] };
        case "CreateStackCommand":
          creates++;
          tags = cmd.input.Tags;
          status = "ROLLBACK_IN_PROGRESS";
          return { StackId: stackId };
        case "DescribeStackEventsCommand":
          return {
            StackEvents: [
              {
                ResourceStatus: "CREATE_FAILED",
                ResourceType: "AWS::EC2::Instance",
                ResourceStatusReason: "InsufficientInstanceCapacity",
              },
            ],
          };
        default:
          throw new Error("Unexpected AWS write");
      }
    });
    const input = {
      credentialId: cred.id,
      requestId: crypto.randomUUID(),
      name: "preview",
      region: "us-east-1",
      size: "m7a.medium",
      diskGiB: 30,
    };
    await expect(owner.remote.providers.createComputeDestination(input)).rejects.toMatchObject({
      code: "COMPUTE_ZONE_ACCESS",
    });
    expect(await repos.computeDestination.byRequest(owner.orgId, input.requestId)).toBeUndefined();
    expect(creates).toBe(0);
    // Pausing recovery must not leave a newly charged VM without a worker.
    await repos.job.update("compute:recovery", { enabled: false });
    try {
      await expect(owner.remote.providers.createComputeDestination(input)).rejects.toMatchObject({
        code: "COMPUTE_RECOVERY_DISABLED",
      });
      expect(offerings).toHaveBeenCalledTimes(1);
    } finally {
      await repos.job.update("compute:recovery", { enabled: true });
    }
    const initial = await owner.remote.providers.createComputeDestination(input);
    await recover(initial.id);
    const read = async () =>
      (await owner.remote.providers.listComputeDestinations()).find((row) => row.id === initial.id);
    expect(await read()).toMatchObject({
      state: "creating",
      provisionStep: "rolling_back",
      error: expect.stringContaining("capacity"),
      serverId: null,
    });
    expect(offerings).toHaveBeenCalledTimes(2);
    expect(
      (await repos.computeDestination.get(owner.orgId, initial.id))?.spec?.availabilityZone,
    ).toBe("us-east-1b");
    status = "ROLLBACK_COMPLETE";
    await recover(initial.id);
    expect(await read()).toMatchObject({
      state: "failed",
      provisionStep: "rolling_back",
      serverId: null,
      providerConsoleUrl: expect.stringContaining(encodeURIComponent(stackId)),
    });
    expect(await owner.remote.providers.createComputeDestination(input)).toMatchObject({
      id: initial.id,
      state: "failed",
    });
    await expect(
      owner.remote.providers.retryComputeDestination({
        destinationId: initial.id,
        revision: initial.revision,
      }),
    ).rejects.toThrow("new creation");
    expect(creates).toBe(1);
    status = undefined;
    stackId += "-stalled";
    const stalled = await owner.remote.providers.createComputeDestination({
      ...input,
      requestId: crypto.randomUUID(),
    });
    await recover(stalled.id);
    await db
      .update(schema.computeDestination)
      .set({ attempts: 89 })
      .where(eq(schema.computeDestination.id, stalled.id));
    await recover(stalled.id);
    const stopped = await repos.computeDestination.get(owner.orgId, stalled.id);
    expect(stopped).toMatchObject({
      state: "failed",
      provisionStep: "cleanup_required",
      serverId: null,
    });
    await expect(
      owner.remote.providers.retryComputeDestination({
        destinationId: stalled.id,
        revision: stalled.revision,
      }),
    ).rejects.toMatchObject({ code: "COMPUTE_CLEANUP_REQUIRED" });
  });

  it("keeps optional Cloudflare user identity in sync across rechecks and rotation without probing on list", async () => {
    const owner = await actor();
    let profileReadable = false;
    let reads = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/client/v4/zones") return cf([]);
      if (path === "/client/v4/user") {
        reads++;
        return profileReadable ? cf({ email: "person@example.org", private: "ignored" }) : cf(null, 403);
      }
      throw new Error("Unexpected endpoint");
    });
    const saved = await owner.remote.credentials.create({
      provider: "cloudflare", name: "DNS", values: { apiToken: "cfut_first" },
    });
    expect(saved.status).toBe("active");
    expect(saved.publicFields.email).toBeUndefined();
    expect(reads).toBe(1);
    profileReadable = true;
    const verified = await owner.remote.credentials.verify(saved.id);
    expect(verified.publicFields.email).toBe("person@example.org");
    expect(JSON.stringify(verified)).not.toMatch(/ignored|cfut_first/);
    expect((await owner.remote.credentials.list()).find(row => row.id === saved.id)?.publicFields.email).toBe("person@example.org");
    expect(reads).toBe(2);
    const rotated = await owner.remote.credentials.update(saved.id, { values: { apiToken: "cfat_second" } });
    expect(rotated.publicFields.email).toBeUndefined();
    expect(reads).toBe(2);
  });

  it.each([["user", "cfut_"], ["account", "cfat_"]] as const)("recovers DNS on the same Cloudflare %s token after an in-place policy edit", async (tokenOwner, prefix) => {
    const owner = await actor();
    const token = prefix + "permission-test-fixture";
    const accountId = "b".repeat(32);
    const zones = [
      { id: "allowed", name: "shop.example", status: "active" },
      { id: "restricted", name: "restricted.example", status: "active" },
    ];
    let workerChecks = 0;
    let zoneLists = 0;
    let zonesAllowed = true;
    let allZonesAllowed = false;
    let selectedZoneVisible = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.cloudflare.com");
      expect(init?.method ?? "GET").toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
      if (url.pathname === "/client/v4/user") return cf({ email: "address@example.org" });
      if (url.pathname === "/client/v4/zones") {
        zoneLists++;
        return zonesAllowed ? cf(zones) : cf(null, 403);
      }
      for (const zone of zones) {
        const path = "/client/v4/zones/" + zone.id;
        if (url.pathname === path) return selectedZoneVisible ? cf(zone) : cf(null, 403);
        if (url.pathname === path + "/dns_records")
          return zone.id === "restricted" && !allZonesAllowed ? cf(null, 403) : cf([]);
      }
      if (url.pathname === "/client/v4/accounts/" + accountId + "/workers/subdomain") {
        workerChecks++;
        return cf({ subdomain: "shop" });
      }
      throw new Error("Unexpected Cloudflare endpoint " + url.pathname);
    });
    const saved = await owner.remote.credentials.create({
      provider: "cloudflare", name: "Account", dnsAccess: "discovery", values: { apiToken: token },
    });
    expect(saved.publicFields.email).toBe(tokenOwner === "user" ? "address@example.org" : undefined);
    expect(await owner.remote.dns.listCredentialZones(saved.id)).toEqual(zones.map(({ id, name }) => ({ id, name })));
    const review = (zone: (typeof zones)[number]) => owner.remote.dns.inspectRoute({
      credentialId: saved.id, hostname: zone.name, recordType: "CNAME", zoneId: zone.id,
    });
    await expect(review(zones[0])).rejects.toMatchObject({ code: "DNS_ROUTE_UNAVAILABLE" });
    const enabled = await owner.remote.credentials.update(saved.id, { values: { manageDns: "on" } });
    expect(enabled.id).toBe(saved.id);
    expect(enabled.publicFields).not.toHaveProperty("dnsAccess");
    await expect(review(zones[1])).rejects.toMatchObject({
      code: "DNS_ZONE_ACCESS_DENIED", details: { dnsRead: "records", tokenOwner },
    });
    await expect(review(zones[0])).resolves.toEqual({ records: [] });
    selectedZoneVisible = false;
    await expect(review(zones[0])).rejects.toMatchObject({
      code: "DNS_ZONE_ACCESS_DENIED", details: { dnsRead: "zone", tokenOwner },
    });
    selectedZoneVisible = true;
    zonesAllowed = false;
    await expect(owner.remote.dns.listCredentialZones(saved.id)).rejects.toMatchObject({
      code: "DNS_ZONES_ACCESS_DENIED", details: { dnsRead: "zones", tokenOwner },
    });
    zonesAllowed = true;
    allZonesAllowed = true;
    await expect(review(zones[1])).resolves.toEqual({ records: [] });
    expect(workerChecks).toBe(0);
    const beforeWorkers = zoneLists;
    await expect(owner.remote.credentials.update(saved.id, { values: { manageWorkers: "on" } })).rejects.toThrow(/account ID/);
    const combined = await owner.remote.credentials.update(saved.id, { values: { manageWorkers: "on", accountId } });
    expect(combined).toMatchObject({ id: saved.id, provider: "cloudflare", status: "active",
      publicFields: { manageDns: "on", manageWorkers: "on", accountId } });
    expect(JSON.stringify(combined)).not.toContain(token);
    expect(workerChecks).toBe(1);
    expect(zoneLists).toBe(beforeWorkers);
    expect((await owner.remote.credentials.list()).filter((row) => row.provider === "cloudflare")).toHaveLength(1);
  });

  it("publishes Worker code and static assets, binds a domain, survives lost responses and isolates another organization", async () => {
    const a = await actor(),
      other = await actor(),
      accountId = "a".repeat(32);
    let tags: string[] | undefined,
      release = "",
      worker = "",
      date = "",
      staticOnly = false,
      uploadedContent = "",
      uploads = 0,
      published = 0;
    const domains: {
      id: string;
      service: string;
      hostname: string;
      zone_id: string;
      environment: string;
    }[] = [];
    const token = "sample-worker-token";
    const asset = {
      path: "/index.html",
      base64: Buffer.from("Hello from OpenShip").toString("base64"),
      contentType: "text/html",
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
      const url = new URL(String(u)),
        path = url.pathname,
        method = init?.method ?? "GET";
      expect(url.origin).toBe("https://api.cloudflare.com");
      const auth = new Headers(init?.headers).get("authorization");
      if (path.endsWith("/workers/assets/upload")) {
        expect(auth).toBe("Bearer asset-session");
        uploadedContent = await ((init!.body as FormData).get(release) as Blob).text();
        expect(uploadedContent).toBe(asset.base64);
        uploads++;
        return cf({ jwt: "assets-ready" }, 201);
      }
      expect(auth).toBe("Bearer " + token);
      const zone = { id: "zone-fixture", name: "fixture.example", status: "active" };
      if (path === "/client/v4/zones") return cf([zone]);
      if (path === "/client/v4/zones/" + zone.id) return cf(zone);
      if (path === "/client/v4/zones/" + zone.id + "/dns_records") {
        expect(method).toBe("GET");
        return cf([]);
      }
      if (path === "/client/v4/accounts/" + accountId + "/billing/history") {
        expect(url.searchParams.get("per_page")).toBe("50");
        const item = {
          id: "charge",
          occurred_at: new Date().toISOString(),
          amount: 2,
          currency: "USD",
          type: "charge",
          invoice_id: "cf-invoice",
        };
        if (url.searchParams.get("page") === "1") return cf(Array.from({ length: 50 }, () => item));
        expect(url.searchParams.get("page")).toBe("2");
        return cf([
          item,
          { ...item, id: "credit", amount: -1, type: "credit" },
          { ...item, id: "old", occurred_at: "2018-01-01T00:00:00Z" },
        ]);
      }
      if (path.endsWith("/workers/subdomain")) return cf({ subdomain: "openship-test" });
      if (path.endsWith("/settings")) return tags ? cf({ tags }) : cf(null, 404);
      if (path.endsWith("/assets-upload-session")) {
        release = JSON.parse(String(init!.body)).manifest[asset.path].hash;
        return cf({ jwt: "asset-session", buckets: [[release]] });
      }
      if (path.endsWith("/workers/domains")) {
        if (method === "PUT")
          domains.push({
            environment: "production",
            id: "domain1",
            ...JSON.parse(String(init!.body)),
          });
        return cf(domains);
      }
      if (path.endsWith("/domains/domain1")) {
        domains.length = 0;
        return cf(null);
      }
      if (path.endsWith("/subdomain")) {
        // Simulate loss after the Worker version was accepted. Recovery must reuse that version.
        if (published === 1) {
          published++;
          throw new Error("Response lost");
        }
        return cf({ enabled: true });
      }
      if (path.includes("/scripts/") && method === "PUT") {
        const form = init!.body as FormData;
        const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
        const uploadedModule = form.get("worker.mjs") as Blob | null;
        worker = (await uploadedModule?.text()) ?? "";
        if (worker === "invalid fixture") return cf(null, 400);
        staticOnly = !uploadedModule;
        if (staticOnly) {
          expect(metadata.main_module).toBeUndefined();
          expect(metadata.bindings).toBeUndefined();
        } else {
          expect(metadata.bindings).toContainEqual({ name: "ASSETS", type: "assets" });
        }
        expect(metadata.assets.jwt).toBe("assets-ready");
        date = metadata.compatibility_date;
        tags = metadata.tags;
        published++;
        return cf({});
      }
      if (method === "DELETE" && path.includes("/scripts/")) {
        tags = undefined;
        return cf(null);
      }
      throw new Error("Unexpected fixture endpoint " + path);
    });
    const cred = await a.remote.credentials.create({
      provider: "cloudflare-workers",
      name: "Workers",
      values: { accountId, apiToken: token, readBilling: "on" },
    });
    expect(cred).toMatchObject({ provider: "cloudflare", publicFields: { manageDns: "off", manageWorkers: "on" } });
    await expect(a.remote.dns.listCredentialZones(cred.id)).rejects.toMatchObject({ code: "DNS_SERVICE_DISABLED" });
    const shared = await a.remote.credentials.update(cred.id, { values: { manageDns: "on" } });
    expect(shared).toMatchObject({ id: cred.id, publicFields: { manageDns: "on", manageWorkers: "on", readBilling: "on" } });
    expect(await a.remote.dns.listCredentialZones(cred.id)).toEqual([{ id: "zone-fixture", name: "fixture.example" }]);
    const review = { credentialId: cred.id, hostname: "fixture.example", zoneId: "zone-fixture", recordType: "CNAME" as const };
    expect(await a.remote.dns.inspectRoute(review)).toEqual({ records: [] });
    await expect(a.remote.dns.inspectRoute({ ...review, hostname: "other.example" })).rejects.toMatchObject({ code: "DNS_ROUTE_UNAVAILABLE" });
    await expect(other.native.dns.listCredentialZones(cred.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const month = new Date().toISOString().slice(0, 7);
    const cfReport = await a.remote.billing.importProviderBilling({ month, credentialId: cred.id });
    expect(cfReport).toMatchObject({
      provider: "cloudflare",
      scope: accountId,
      invoices: [{ id: "cf-invoice" }],
      activity: [
        { id: "charge", amount: { amount: "2", currency: "USD" } },
        { id: "credit", amount: { amount: "-1", currency: "USD" } },
      ],
    });
    expect(await other.native.billing.listProviderBilling({ month })).toEqual([]);
    const spec = {
      credentialId: cred.id,
      region: "global",
      size: "worker",
      diskGiB: 30,
      requestId: crypto.randomUUID(),
      name: "Web",
    };
    const [one, two] = await Promise.all([
      a.remote.providers.createComputeDestination(spec),
      a.native.providers.createComputeDestination(spec),
    ]);
    expect(one.id).toBe(two.id);
    await recover(one.id);
    await expect(
      other.remote.providers.createComputeDestination({ ...spec, requestId: crypto.randomUUID() }),
    ).rejects.toThrow();
    expect(await other.remote.providers.listComputeDestinations()).toEqual([]);
    const current = async () => (await a.remote.providers.listComputeDestinations())[0]!;
    expect(await current()).toMatchObject({ state: "ready", serverId: null });
    const base = { destinationId: one.id, revision: one.revision };
    await expect(
      other.native.providers.publishComputeWorker({
        ...base,
        bundle: { module: "//fixture", assets: [] },
      }),
    ).rejects.toThrow();
    await a.remote.providers.publishComputeWorker({
      ...base,
      bundle: { module: "invalid fixture", assets: [] },
    });
    await recover(one.id);
    const failed = await current();
    expect(failed).toMatchObject({ state: "failed", canPublish: true, url: null });
    const source = "export default { fetch(request,env) { return env.ASSETS.fetch(request); } };";
    await a.native.providers.publishComputeWorker({
      destinationId: one.id,
      revision: failed.revision,
      bundle: { module: source, assets: [asset] },
    });
    await drainBackgroundWork();
    expect(uploads).toBe(1);
    expect((await current()).state).toBe("publishing");
    await recover(one.id);
    const row = await current();
    expect(row.state).toBe("ready");
    expect(row.url).toMatch(/^https:\/\/os-.+\.openship-test\.workers\.dev$/);
    expect(worker).toBe(source);
    expect(uploads).toBe(1);
    if (process.env.OPENSHIP_TEST_WORKERD) {
      const { verifyComputeWorker } = await import("../../helpers/compute-worker-runtime");
      await verifyComputeWorker(
        process.env.OPENSHIP_TEST_WORKERD,
        worker,
        Buffer.from(uploadedContent, "base64"),
        date,
      );
    }
    expect((await repos.computeDestination.get(a.orgId, one.id))?.payloadEnc).toBeNull();
    await expect(
      a.native.providers.publishComputeWorker({ ...base, bundle: { module: source, assets: [] } }),
    ).rejects.toThrow();
    const route = { destinationId: one.id, hostname: "www.example.test", zoneId: "b".repeat(32) };
    await a.remote.providers.setComputeWorkerDomain({
      ...route,
      enabled: true,
      revision: row.revision,
    });
    await recover(one.id);
    const attached = await current();
    expect(attached.domains).toEqual([route.hostname]);
    await expect(
      a.native.providers.removeComputeDestination({
        destinationId: one.id,
        revision: attached.revision,
      }),
    ).rejects.toThrow();
    await a.native.providers.setComputeWorkerDomain({
      ...route,
      enabled: false,
      revision: attached.revision,
    });
    await recover(one.id);
    await a.remote.providers.publishComputeWorker({
      destinationId: one.id,
      revision: (await current()).revision,
      bundle: { assets: [asset] },
    });
    await recover(one.id);
    expect(await current()).toMatchObject({ state: "ready" });
    expect(staticOnly).toBe(true);
    await a.remote.providers.removeComputeDestination({
      destinationId: one.id,
      revision: (await current()).revision,
    });
    await recover(one.id);
    expect(await a.remote.providers.listComputeDestinations()).toEqual([]);
    expect(await a.native.providers.createComputeDestination(spec)).toMatchObject({
      id: one.id,
      state: "deleted",
    });
    await a.remote.credentials.remove(cred.id);
  }, 90_000);

  it.each(["aws", "azure"] as const)(
    "connects, recovers, registers a pinned SSH destination, resizes and deprovisions %s",
    async (provider) => {
      const a = await actor(),
        other = await actor();
      const region = provider === "aws" ? "us-east-1" : "eastus";
      const size = provider === "aws" ? "t3.small" : "Standard_B2s";
      vi.stubEnv("OPENSHIP_COMPUTE_MANAGEMENT_IP", "9.9.9.9");
      // Inventory annotations are unrelated to provisioning and would dial the test runner’s host.
      vi.spyOn(localHost, "ensureLocalServer").mockResolvedValue(null);
      vi.spyOn(capacity, "getHostCapacity").mockResolvedValue(UNKNOWN_CAPACITY);
      vi.spyOn(geo, "primeGeo").mockResolvedValue(undefined);
      const dockerSocket =
        process.env.RUN_DOCKER_E2E === "1" ? resolveLocalDockerSocketPath() : undefined;
      const host = fixtureHostKey();
      const boot = "OPENSHIP_SSH_HOST_KEY=" + host.public;
      let bootReady = false;
      let denyDeleteOnce = true;
      let machineReads = 0;
      let machinePresent = true;
      let powerState = "stopped";
      const powerCalls: string[] = [];
      function acceptPower(action: string) {
        powerCalls.push(action);
        powerState = action === "start" ? "running" : provider === "aws" ? "stopped" : "deallocated";
        if (powerCalls.length === 1) throw new Error("Transport closed after provider accepted start");
      }
      let provisioningMachine = false;
      let liveSize = provider === "aws" ? "t3.large" : "Standard_D4s_v5";
      const ip = "8.8.4.4";
      const externalMachine = provider === "aws" ? "i-1234567890abcdef0" : "production";
      let loginKey: string | undefined,
        accepts = 0,
        creates = 0,
        changes = 0,
        deletes = 0;
      const closeSsh = await listenForComputeSsh(ip, host.private, () => loginKey, () => { accepts++; }, dockerSocket);
      let initialBootstrap: string | undefined;
      const readBootstrap = (encoded: string, creating: boolean) => {
        if (creating) initialBootstrap = encoded;
        else expect(encoded).toBe(initialBootstrap);
        const script = Buffer.from(encoded, "base64").toString();
        expect(script).not.toMatch(/docker|package_update|packages:|apt-get/);
        expect(script).toContain("OPENSHIP_SSH_HOST_KEY=");
        expect(script).not.toContain("PRIVATE KEY");
        loginKey = /ssh-rsa ([a-zA-Z0-9+/=]+) openship/.exec(script)![1];
      };
      let azureSubscriptionOwner = false;
      const azurePrincipal = crypto.randomUUID();
      const fields =
        provider === "aws"
          ? {
              roleArn: "arn:aws:iam::111122223333:role/OpenShip",
              accessKeyId: "fixture",
              secretAccessKey: "fixture-secret",
            }
          : {
              tenantId: crypto.randomUUID(),
              subscriptionId: crypto.randomUUID(),
              clientId: crypto.randomUUID(),
              resourceGroup: "test-group",
              clientSecret: "fixture-secret",
            };
      if (provider === "aws") {
        let stack: any;
        vi.spyOn(STSClient.prototype, "send").mockImplementation(async (cmd: any) => {
          expect(cmd.input.ExternalId).toMatch(/^openship-/);
          return {
            Credentials: {
              AccessKeyId: "temp",
              SecretAccessKey: "temp-secret",
              SessionToken: "token",
            },
          };
        });
        vi.spyOn(SSMClient.prototype, "send").mockResolvedValue({
          Parameter: { Value: "ami-a1234" },
        });
        vi.spyOn(EC2Client.prototype, "send").mockImplementation(async (command: any) => {
          if (command.constructor.name === "DescribeInstanceTypeOfferingsCommand") {
            if (!command.input.Filters && command.input.MaxResults === 5) return { InstanceTypeOfferings: [] };
            expect(command.input.Filters).toEqual([{ Name: "instance-type", Values: [size] }]);
            return { InstanceTypeOfferings: [{ Location: "us-east-1b" }] };
          }
          if (command.constructor.name === "DescribeInstanceTypesCommand") {
            if (!command.input.NextToken)
              return {
                NextToken: "next-types",
                InstanceTypes: [
                  {
                    InstanceType: "r7i.8xlarge",
                    VCpuInfo: { DefaultVCpus: 32 },
                    MemoryInfo: { SizeInMiB: 262144 },
                  },
                ],
              };
            expect(command.input.NextToken).toBe("next-types");
            return {
              InstanceTypes: [
                {
                  InstanceType: size,
                  VCpuInfo: { DefaultVCpus: 2 },
                  MemoryInfo: { SizeInMiB: 4096 },
                },
              ],
            };
          }
          if (command.constructor.name === "DescribeInstancesCommand") {
            const requested = command.input.Filters.find(
              (filter: { Name: string }) => filter.Name === "instance-id",
            );
            if (requested?.Values?.[0] === "i-1234") {
              machineReads++;
              const managed = { InstanceId: "i-1234", InstanceType: liveSize, State: {Name: powerState} };
              return { Reservations: [{Instances: machinePresent ? [managed] : []}] };
            }
            expect(command.input.MaxResults).toBe(50);
            if (requested) expect(requested.Values).toEqual([externalMachine]);
            return {
              Reservations: [
                {
                  Instances: [
                    {
                      InstanceId: externalMachine,
                      PublicIpAddress: ip,
                      InstanceType: size,
                      Tags: [{ Key: "Name", Value: "production" }],
                    },
                    { InstanceId: "i-windows", Platform: "Windows" },
                  ],
                },
              ],
            };
          }
          if (["StartInstancesCommand", "StopInstancesCommand"].includes(command.constructor.name)) {
            expect(command.input.InstanceIds).toEqual(["i-1234"]);
            acceptPower(command.constructor.name === "StartInstancesCommand" ? "start" : "stop");
            return {};
          }
          expect(command.constructor.name).toBe("GetConsoleOutputCommand");
          return { Output: Buffer.from(bootReady ? boot : "").toString("base64") };
        });
        vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (cmd: any) => {
          const name = cmd.constructor.name,
            data = cmd.input;
          if (name === "DescribeStacksCommand") {
            if (!stack)
              throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
            return { Stacks: [provisioningMachine ? { ...stack, StackStatus: "CREATE_IN_PROGRESS" } : stack] };
          }
          if (name === "DescribeStackEventsCommand")
            return { StackEvents: [{ LogicalResourceId: "Machine", ResourceStatus: "CREATE_IN_PROGRESS" }] };
          if (name === "DeleteStackCommand") {
            if (denyDeleteOnce) {
              denyDeleteOnce = false;
              throw Object.assign(new Error("private denial"), {
                name: "AccessDenied",
                $metadata: { httpStatusCode: 403 },
              });
            }
            deletes++;
            stack = undefined;
            return {};
          }
          const template = JSON.parse(data.TemplateBody);
          expect(template.Resources.Subnet.Properties.AvailabilityZone).toBe("us-east-1b");
          const vm = template.Resources.Machine.Properties;
          readBootstrap(vm.UserData, name === "CreateStackCommand");
          expect(vm.MetadataOptions.HttpTokens).toBe("required");
          expect(template.Resources.Firewall.Properties.SecurityGroupIngress[0]).toMatchObject({
            FromPort: 22,
            CidrIp: "9.9.9.9/32",
          });
          if (name === "CreateStackCommand") {
            creates++;
            expect(data.StackPolicyBody).toContain("Update:Replace");
            stack = {
              StackId: "arn:aws:cloudformation:us-east-1:111122223333:stack/fixture/one",
              StackStatus: "CREATE_COMPLETE",
              Tags: data.Tags,
              Outputs: [
                {
                  OutputKey: "AvailabilityZone",
                  OutputValue: template.Outputs.AvailabilityZone.Value,
                },
                { OutputKey: "Image", OutputValue: "ami-a1234" },
                { OutputKey: "Size", OutputValue: vm.InstanceType },
                { OutputKey: "Address", OutputValue: ip },
                { OutputKey: "Instance", OutputValue: "i-1234" },
              ],
            };
            throw new Error("Create response lost");
          }
          if (name === "UpdateStackCommand") {
            changes++;
            liveSize = vm.InstanceType;
            stack.Tags = data.Tags;
            stack.StackStatus = "UPDATE_COMPLETE";
            stack.Outputs.find((o: any) => o.OutputKey === "Size").OutputValue = vm.InstanceType;
            return {};
          }
          throw new Error("Unexpected AWS operation");
        });
      } else {
        let stack: any;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
          const url = new URL(String(u)),
            method = init?.method ?? "GET";
          if (url.origin === "https://login.microsoftonline.com")
            return Response.json({ access_token: "header." + Buffer.from(JSON.stringify({ oid: azurePrincipal })).toString("base64url") + ".fixture" });
          if (url.origin !== "https://management.azure.com")
            throw new Error("Unexpected API origin");
          if (url.pathname.endsWith("/providers/Microsoft.Authorization/roleAssignments")) {
            expect(url.searchParams.get("$filter")).toBe(`atScope() and assignedTo('${azurePrincipal}')`);
            const scope = "/subscriptions/" + fields.subscriptionId + (azureSubscriptionOwner ? "" : "/resourceGroups/test-group");
            return Response.json({ value: [{ properties: { scope, roleDefinitionId: "/providers/Microsoft.Authorization/roleDefinitions/8e3af657-a8ff-443c-a75c-2fe8c4bcb635" } }] });
          }
          if (
            url.pathname.endsWith("/invoices") &&
            url.pathname.startsWith("/providers/Microsoft.Billing/")
          ) {
            expect(url.pathname).toContain("/billingSubscriptions/" + fields.subscriptionId + "/");
            const details = {
              subscriptionId: fields.subscriptionId,
              invoiceDate: new Date().toISOString(),
              billedAmount: { currency: "EUR", value: 7.7 },
            };
            return Response.json({
              value: [
                { name: "bill", properties: details },
                { name: "foreign", properties: { ...details, subscriptionId: "other" } },
              ],
            });
          }
          if (url.pathname.endsWith("/providers/Microsoft.CostManagement/query")) {
            expect([
              "/subscriptions/" + fields.subscriptionId + "/resourceGroups/test-group",
              "/subscriptions/" + fields.subscriptionId,
            ]).toContain(url.pathname.split("/providers/")[0]);
            expect(JSON.parse(String(init?.body)).type).toBe("ActualCost");
            return Response.json({
              properties: {
                columns: [{ name: "Currency" }, { name: "PreTaxCost" }],
                rows: [["EUR", 4.75]],
              },
            });
          }
          if (!url.pathname.includes("/providers/")) return Response.json({ id: url.pathname });
          if (
            url.pathname ===
            `/subscriptions/${fields.subscriptionId}/providers/Microsoft.Compute/skus`
          ) {
            expect(method).toBe("GET");
            expect(url.searchParams.get("$filter")).toBe("location eq 'eastus'");
            const sku = {
              name: size,
              locations: [region],
              resourceType: "virtualMachines",
              capabilities: [
                { name: "vCPUs", value: "2" },
                { name: "MemoryGB", value: "4" },
                { name: "CpuArchitectureType", value: "x64" },
              ],
            };
            return Response.json({
              value: [
                sku,
                {
                  ...sku,
                  name: "restricted",
                  restrictions: [{ type: "Location", values: [region] }],
                },
                {
                  ...sku,
                  name: "restricted-info",
                  restrictions: [{ type: "Location", restrictionInfo: { locations: [region] } }],
                },
                {
                  ...sku,
                  name: "arm",
                  capabilities: [
                    ...sku.capabilities,
                    { name: "CpuArchitectureType", value: "Arm64" },
                  ],
                },
                {
                  ...sku,
                  name: "legacy",
                  capabilities: [...sku.capabilities, { name: "HyperVGenerations", value: "V1" }],
                },
              ],
            });
          }
          const nics = `/subscriptions/${fields.subscriptionId}/resourceGroups/test-group/providers/Microsoft.Network`;
          if (
            url.pathname.endsWith("/virtualMachines") ||
            url.pathname.endsWith("/virtualMachines/production")
          ) {
            expect(method).toBe("GET");
            const vm = {
              name: externalMachine,
              location: region,
              properties: {
                storageProfile: { osDisk: { osType: "Linux" } },
                hardwareProfile: { vmSize: size },
                osProfile: { adminUsername: "root", customData: "never expose bootstrap data" },
                networkProfile: {
                  networkInterfaces: [{ id: nics + "/networkInterfaces/external" }],
                },
              },
            };
            return Response.json(url.pathname.endsWith("/production") ? vm : { value: [vm] });
          }
          if (url.pathname.endsWith("/networkInterfaces/external"))
            return Response.json({
              properties: {
                ipConfigurations: [
                  { properties: { publicIPAddress: { id: nics + "/publicIPAddresses/external" } } },
                ],
              },
            });
          if (url.pathname.endsWith("/publicIPAddresses/external"))
            return Response.json({ properties: { ipAddress: ip } });
          if (url.pathname.includes("/deploymentStacks/")) {
            if (method === "GET") return Response.json(stack && provisioningMachine ? {...stack, properties: {provisioningState: "Creating"}} : stack ?? {}, { status: stack ? 200 : 404 });
            if (method === "DELETE") {
              deletes++;
              stack = undefined;
              return new Response(null, { status: 202 });
            }
            const data = JSON.parse(String(init?.body)),
              resources = data.properties.template.resources;
            const vm = resources.find(
              (r: any) => r.type === "Microsoft.Compute/virtualMachines",
            ).properties;
            readBootstrap(vm.osProfile.customData, !stack);
            if (stack) {
              changes++;
              liveSize = vm.hardwareProfile.vmSize;
            } else {
              creates++;
            }
            stack = {
              id: url.pathname,
              tags: data.tags,
              properties: { provisioningState: "Succeeded" },
            };
            if (creates === 1 && changes === 0) throw new Error("Create response lost");
            return new Response(null, { status: 202 });
          }
          if (/\/virtualMachines\/os-[a-f0-9]+\/(start|deallocate)$/.test(url.pathname)) {
            expect(method).toBe("POST");
            acceptPower(url.pathname.endsWith("/start") ? "start" : "stop");
            return new Response(null, { status: 202 });
          }
          if (!stack && method === "GET") return Response.json({}, { status: 404 });
          if (/\/virtualMachines\/[^/]+$/.test(url.pathname) && url.searchParams.get("$expand") === "instanceView") {
            machineReads++;
            expect(method).toBe("GET");
            return machinePresent ? Response.json({
              name: url.pathname.split("/").at(-1), tags: stack.tags,
              properties: { hardwareProfile: {vmSize: liveSize}, instanceView: {statuses: [{code: "PowerState/" + powerState}]} },
            }) : Response.json({}, {status: 404});
          }
          if (url.pathname.includes("/publicIPAddresses/"))
            return Response.json({ properties: { ipAddress: ip } });
          if (url.pathname.endsWith("/runCommands/host-identity"))
            return Response.json({
              properties: { instanceView: { output: bootReady ? boot : "" } },
            });
          throw new Error("Unexpected Azure resource");
        });
      }
      try {
        if (provider === "azure") {
          const values = Object.fromEntries(Object.entries(fields).filter(([, v]) => !!v));
          await expect(a.remote.credentials.create({ provider: "azure-compute", name: provider, values: { ...values, administratorAccess: "on" } })).rejects.toThrow(/Owner/);
          const scoped = await a.remote.credentials.create({ provider: "azure-compute", name: provider, values: { ...values, administratorAccess: "off" } });
          await expect(a.remote.credentials.update(scoped.id, { values: { administratorAccess: "on", readBilling: "on" } })).rejects.toThrow(/Owner/);
          expect((await a.remote.credentials.list()).find(row => row.id === scoped.id)?.publicFields.administratorAccess).toBe("off");
          await a.remote.credentials.remove(scoped.id);
          azureSubscriptionOwner = true;
          await expect(a.remote.credentials.create({ provider: "azure-compute", name: provider, values: { ...values, administratorAccess: "off" } })).rejects.toThrow(/Limited access/);
        }
        const cred = await a.remote.credentials.create({
          provider: provider + "-compute",
          name: provider,
          values: {
            ...Object.fromEntries(Object.entries(fields).filter(([, v]) => !!v)),
            ...(provider === "azure" && { administratorAccess: "on" }),
            readBilling: "on",
          },
        });
        const input = {
          requestId: crypto.randomUUID(),
          credentialId: cred.id,
          region,
          size,
          diskGiB: 30,
          name: provider + " host",
        };
        // Discover and register an externally owned VM using the same server operation as the SSH form.
        const query = { credentialId: cred.id, provider, region };
        await expect(
          a.native.providers.listComputeMachines({ ...query, provider: "cloudflare" }),
        ).rejects.toThrow();
        await expect(other.remote.providers.listComputeMachines(query)).rejects.toThrow();
        await expect(other.remote.providers.listComputeSizes(query)).rejects.toThrow();
        const priceQuery = { ...query, size, diskGiB: 30 };
        await expect(other.remote.providers.estimateComputeDestination(priceQuery)).rejects.toThrow();
        await expect(
          a.native.providers.estimateComputeDestination({ ...priceQuery, provider: "cloudflare" }),
        ).rejects.toThrow();
        await expect(
          a.remote.providers.estimateComputeDestination({ ...priceQuery, diskGiB: 0 }),
        ).rejects.toThrow();
        await expect(
          a.native.providers.listComputeSizes({ ...query, provider: "cloudflare" }),
        ).rejects.toThrow();
        if (provider === "aws") {
          const location = "US East (N. Virginia)";
          const regionalRate = (key: string, values: Record<string, string>) =>
            Response.json({ regions: { [location]: { [key]: values } } });
          const locations = () => Response.json({ [location]: { code: region, type: "AWS Region" } });
          const linux = () => regionalRate("linux", { "Instance Type": size, Unit: "Hrs", price: "0.02" });
          const pricing = vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(locations())
            .mockResolvedValueOnce(linux())
            .mockResolvedValueOnce(locations())
            .mockResolvedValueOnce(linux())
            .mockResolvedValueOnce(
              regionalRate("Storage General Purpose gp3 GB Mo", { price: "0.08" }),
            )
            .mockResolvedValueOnce(
              regionalRate("Hourly charge for In use Public IPv4 Addresses per Hrs", {
                price: "0.005",
              }),
            );
          try {
            expect(await a.remote.providers.listComputeSizes(query)).toEqual([
              { id: size, vcpus: 2, memoryGiB: 4, hourlyPriceUsd: 0.02 },
              { id: "r7i.8xlarge", vcpus: 32, memoryGiB: 256 },
            ]);
            expect(await a.remote.providers.estimateComputeDestination(priceQuery)).toEqual({
              currency: "USD",
              computeHourly: 0.02,
              diskMonthly: 2.4,
              ipv4Hourly: 0.005,
            });
            expect(creates).toBe(0);
          } finally {
            pricing.mockRestore();
          }
        } else {
          expect(await a.remote.providers.listComputeSizes(query)).toEqual([{ id: size, vcpus: 2, memoryGiB: 4 }]);
        }
        const inventory = await a.remote.providers.listComputeMachines(query);
        expect(inventory.machines.map((m) => m.id)).toEqual([externalMachine]);
        const [machine] = (
          await a.native.providers.listComputeMachines({ ...query, machineId: externalMachine })
        ).machines;
        expect(machine).toMatchObject({
          id: externalMachine,
          name: "production",
          sshHost: ip,
          region,
          size,
        });
        expect(JSON.stringify(machine)).not.toContain("customData");
        const existingKey = ssh2.utils.generateKeyPairSync("ed25519");
        loginKey = existingKey.public.split(" ")[1];
        const cloud = env.CLOUD_MODE;
        let attached;
        try {
          env.CLOUD_MODE = true;
          await repos.managementBilling.ensure(a.orgId, managementNamespace(a.orgId));
          await repos.managementBilling.update(a.orgId, {
            checkedAt: new Date(),
            verified: {
              servers: 1,
              baseIncluded: false,
              priceCents: 1000,
              periodEnd: new Date(Date.now() + 86_400_000).toISOString(),
              cancelAtPeriodEnd: false,
              status: "active",
            },
          });
          attached = await a.remote.servers.create({
            sourceMachine: { ...query, machineId: machine.id },
            name: machine.name,
            sshHost: machine.sshHost!,
            sshUser: machine.sshUser ?? "root",
            sshAuthMethod: "key",
            sshPrivateKey: existingKey.private,
          });
        } finally {
          env.CLOUD_MODE = cloud;
        }
        expect((await repos.server.getInOrganization(attached.id, a.orgId))?.sshHostKey).toBe(
          host.public.split(" ")[1],
        );
        expect((await a.native.servers.destinations()).servers.map((row) => row.id)).toContain(
          attached.id,
        );
        const attachment = { id: attached.id, name: machine.name, provider, credentialId: cred.id };
        expect(await a.remote.providers.listProviderResources({ provider, credentialId: cred.id }))
          .toContainEqual({ kind: "server", ...attachment });
        expect(await other.native.providers.listProviderResources({ provider, credentialId: cred.id })).toEqual([]);
        expect(await a.remote.providers.listProviderAttachments()).toEqual([attachment]);
        expect(await a.native.providers.listProviderAttachments({ provider, credentialId: cred.id })).toEqual([attachment]);
        expect(await a.remote.providers.listProviderAttachments({ provider: "cloudflare" })).toEqual([]);
        expect(await a.remote.providers.listProviderAttachments({ credentialId: "another-account" })).toEqual([]);
        expect(await other.remote.providers.listProviderAttachments()).toEqual([]);
        expect(attached.cloudResource).toEqual({ credentialId: cred.id, provider });
        expect(await repos.computeDestination.forServer(a.orgId, attached.id)).toBeUndefined();
        if (dockerSocket) {
          const project = await seedProject(a.orgId, {
            serverId: attached.id,
            slug: "existing-" + crypto.randomUUID().slice(0, 12),
            framework: "docker-compose",
            runtimeMode: "docker",
            routeStrategy: "container-ip",
          });
          await (
            await import("../../helpers/compute-workload")
          ).verifyComputeWorkload(project, attached.id);
          await db
            .update(schema.project)
            .set({ serverId: null })
            .where(eq(schema.project.id, project.id));
        }
        await a.remote.servers.remove(attached.id);
        expect([creates, changes, deletes]).toEqual([0, 0, 0]);
        const initial = await a.remote.providers.createComputeDestination(input);
        expect(initial.canRemove).toBe(false);
        expect((await repos.server.listManagementSlots(a.orgId)).map((slot) => slot.id)).toEqual([
          initial.id,
        ]);
        expect(initial).toMatchObject({ provisionStep: "queued", state: "creating" });
        expect(await a.remote.providers.listComputeDestinations({ provider: "cloudflare" })).toEqual([]);
        expect(await a.remote.providers.listComputeDestinations({ credentialId: "another-account" })).toEqual([]);
        const list = async () => (await a.native.providers.listComputeDestinations({ provider, credentialId: cred.id }))[0]!;
        await drainBackgroundWork();
        expect(await list()).toMatchObject({
          state: "creating",
          provisionStep: "provisioning",
          serverId: null,
        });
        provisioningMachine = true;
        await recover(initial.id);
        expect(await list()).toMatchObject({state: "creating", provisionStep: "allocating", serverId: null, canRemove: true});
        provisioningMachine = false;
        await recover(initial.id);
        expect(await list()).toMatchObject({
          state: "creating",
          provisionStep: "booting",
          serverId: null,
        });
        bootReady = true;
        await recover(initial.id);
        const ready = await list();
        expect(ready).toMatchObject({ state: "ready" });
        expect(ready.serverId).toBeTruthy();
        expect((await repos.server.listManagementSlots(a.orgId)).map((slot) => slot.id)).toEqual([
          ready.serverId,
        ]);
        const server = await repos.server.getInOrganization(ready.serverId!, a.orgId);
        expect(server?.sshPrivateKey).toMatch(/^enc1:/);
        expect(server?.sshHostKey).toBe(host.public.split(" ")[1]);
        expect((await a.remote.servers.get(ready.serverId!)).cloudResource).toMatchObject({
          destinationId: ready.id,
          provider,
          credentialId: cred.id,
        });
        await verifyHostedCluster(a, other, ready.serverId!);
        const resourceRef = {destinationId: ready.id};
        const creationReads = machineReads;
        await expect(other.remote.providers.getComputeMachine(resourceRef)).rejects.toThrow();
        expect(machineReads).toBe(creationReads);
        await expect(a.remote.providers.getComputeMachine(resourceRef)).resolves.toMatchObject({
          machine: {id: expect.any(String), size: liveSize, state: "stopped", consoleUrl: expect.stringContaining(provider === "aws" ? "#InstanceDetails:instanceId=i-1234" : "/Microsoft.Compute/virtualMachines/os-")},
        });
        machinePresent = false;
        await expect(a.native.providers.getComputeMachine(resourceRef)).resolves.toEqual({machine: null});
        expect(machineReads).toBe(creationReads + 2);
        machinePresent = true;
        const saved = await repos.computeDestination.get(a.orgId, ready.id);
        expect(saved?.spec?.size).toBe(size);
        expect(saved?.privateKeyEnc).toBeNull();
        expect(creates).toBe(1);
        expect((await a.native.servers.destinations()).servers.map((s) => s.id)).toContain(
          ready.serverId,
        );
        expect((await other.native.servers.destinations()).servers.map((s) => s.id)).not.toContain(
          ready.serverId,
        );
        await expect(a.remote.servers.remove(ready.serverId!)).rejects.toThrow();
        await expect(a.remote.credentials.remove(cred.id)).rejects.toThrow();
        await expect(
          a.remote.providers.createComputeDestination({ ...input, name: "different" }),
        ).rejects.toThrow();
        const bound = await seedProject(a.orgId, {
          serverId: ready.serverId,
          slug: "compute-" + crypto.randomUUID().slice(0, 12),
          framework: "docker-compose",
          runtimeMode: "docker",
          routeStrategy: "container-ip",
        });
        if (dockerSocket) {
          const { verifyComputeWorkload } = await import("../../helpers/compute-workload");
          await verifyComputeWorkload(bound, ready.serverId!);
        }
        await expect(
          a.remote.providers.removeComputeDestination({
            destinationId: ready.id,
            revision: ready.revision,
          }),
        ).rejects.toThrow();
        expect(await repos.server.getInOrganization(ready.serverId!, a.orgId)).toBeTruthy();
        expect(deletes).toBe(0);
        await db
          .update(schema.project)
          .set({ serverId: null })
          .where(eq(schema.project.id, bound.id));
        const ref = { destinationId: ready.id, revision: ready.revision };
        await expect(other.remote.providers.setComputePower({ ...ref, power: "start" })).rejects.toThrow();
        await expect(a.native.providers.setComputePower({ ...ref, revision: ref.revision - 1, power: "start" })).rejects.toThrow();
        for (const power of ["start", "stop", "start"] as const) {
          const command = { ...ref, revision: (await list()).revision, power };
          const result = await a.remote.providers.setComputePower(command);
          await expect(a.native.providers.setComputePower(command)).rejects.toMatchObject({code:"COMPUTE_CHANGED"});
          expect(result.state).toBe(power === "start" ? "starting" : "stopping");
          await drainBackgroundWork();
          await recover(ready.id);
          expect(await list()).toMatchObject({ state: "ready", serverId: ready.serverId });
          expect((await a.native.providers.getComputeMachine(resourceRef)).machine?.state).toBe(powerState);
        }
        expect(powerCalls).toEqual(["start", "stop", "start"]);
        const resize = {
          destinationId: ready.id,
          revision: (await list()).revision,
          size: provider === "aws" ? "t3.medium" : "Standard_B2ms",
          ports: [{ protocol: "tcp" as const, port: 587, source: "0.0.0.0/0" }],
        };
        await expect(other.native.providers.resizeComputeDestination(resize)).rejects.toThrow();
        await a.native.providers.resizeComputeDestination(resize);
        await recover(ready.id);
        await recover(ready.id);
        expect(await list()).toMatchObject({
          state: "ready",
          serverId: ready.serverId,
          size: resize.size,
          ports: resize.ports,
        });
        expect(changes).toBe(1);
        expect(liveSize).toBe(resize.size);
        await a.remote.providers.resizeComputeDestination({...resize, revision: (await list()).revision, size});
        await recover(ready.id);
        await recover(ready.id);
        expect(await list()).toMatchObject({state: "ready", size, serverId: ready.serverId});
        expect(liveSize).toBe(size);
        expect(changes).toBe(2);
        expect(accepts).toBeGreaterThanOrEqual(2);
        await a.remote.providers.removeComputeDestination({
          destinationId: ready.id,
          revision: (await list()).revision,
        });
        await recover(ready.id);
        if (provider === "aws") {
          const failed = await list();
          expect(failed).toMatchObject({
            state: "failed",
            deleting: true,
            serverId: null,
            registeredServerId: ready.serverId,
          });
          expect(failed.error).not.toContain("private denial");
          expect(
            await a.remote.credentials.remove(cred.id).then(
              () => true,
              () => false,
            ),
          ).toBe(false);
          await a.native.providers.retryComputeDestination({
            destinationId: ready.id,
            revision: failed.revision,
          });
          await recover(ready.id);
        }
        await recover(ready.id);
        expect(await a.remote.providers.listComputeDestinations()).toEqual([]);
        expect(await repos.computeDestination.get(a.orgId, ready.id)).toMatchObject({
          spec: null, name: null, account: null, resourceId: null,
          publicKey: null, privateKeyEnc: null, credentialId: null,
        });
        const history = await a.remote.providers.listComputeDestinations({ history: "include" });
        expect(history).toMatchObject([
          {
            state: "deleted",
            registeredServerId: ready.serverId,
            credentialId: cred.id,
            serverId: null,
          },
        ]);
        expect(await other.native.providers.listComputeDestinations({ history: "include" })).toEqual(
          [],
        );
        // A closed browser cannot strand a paid VM while it is waiting for its first boot.
        bootReady = false;
        const unfinished = await a.remote.providers.createComputeDestination({...input, requestId:crypto.randomUUID()});
        await drainBackgroundWork();
        await recover(unfinished.id);
        const observed = await list();
        expect(observed).toMatchObject({id:unfinished.id, state:"creating", canRemove:true, serverId:null});
        await a.native.providers.removeComputeDestination({destinationId:unfinished.id, revision:observed.revision});
        await recover(unfinished.id);
        await recover(unfinished.id);
        expect(await a.remote.providers.listComputeDestinations()).toEqual([]);
        expect(deletes).toBe(2);
        if (provider === "azure") {
          const month = new Date().toISOString().slice(0, 7);
          expect(
            await a.remote.billing.importProviderBilling({ month, credentialId: cred.id }),
          ).toMatchObject({
            charges: [{ amount: "4.75", currency: "EUR" }],
            invoiceAccess: "portal",
          });
          const subscription = await a.remote.credentials.create({
            provider: "azure-compute",
            name: "Subscription reporting",
            values: {
              ...Object.fromEntries(Object.entries(fields).filter(([, v]) => !!v)),
              readBilling: "subscription",
            },
          });
          expect(
            await a.native.billing.importProviderBilling({ month, credentialId: subscription.id }),
          ).toMatchObject({
            invoiceAccess: "available",
            invoices: [{ id: "bill", total: { amount: "7.7", currency: "EUR" } }],
          });
          expect(await a.native.billing.listProviderBilling({ month })).toMatchObject([
            { accountName: "Subscription reporting" },
          ]);
          const reports = await a.remote.billing.listProviderBilling({ month, scopes: "all" });
          expect(reports.map(row => row.credentialId).sort()).toEqual([cred.id, subscription.id].sort());
        }
        expect(deletes).toBe(2);
        expect(await repos.server.getInOrganization(ready.serverId!, a.orgId)).toBeUndefined();
      } finally {
        await closeSsh();
      }
    },
    process.env.RUN_DOCKER_E2E === "1" ? 240_000 : 90_000,
  );
});
