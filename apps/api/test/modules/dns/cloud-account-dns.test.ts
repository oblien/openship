import "../jobs/_env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Resolver } from "node:dns/promises";
import { Route53Client, type ResourceRecordSet } from "@aws-sdk/client-route-53";
import { awsDnsClient, azureDnsClient } from "@repo/adapters/compute";
import { cloudAccountDnsProvider } from "@repo/platform/engine/modules/dns/providers/cloud-account.provider";
import { dnsRecordSnapshot, isOpenshipManaged } from "@repo/platform/engine/modules/dns/types";
import { issueManagedDnsCertificate } from "@repo/platform/engine/modules/domains/dns-certificate-order";
import { repos } from "@repo/db";
import * as dnsConnections from "@repo/platform/engine/modules/dns/dns-credential.service";
import { seedOrg } from "../../helpers/seed";

afterEach(() => vi.restoreAllMocks());

describe("cloud accounts in the domain record and DNS-01 workflows", () => {
  it("creates Route 53 records atomically, compares absolute targets, and conditionally removes only the owner's record", async () => {
    const sets = new Map<string, ResourceRecordSet>();
    const zone = "Z1234:example.test";
    const key = (name: string, type: string) => name.replace(/\.$/, "").toLowerCase() + ":" + type;
    const send = vi.spyOn(Route53Client.prototype, "send");
    send.mockImplementation(async (cmd: any) => {
      const arg = cmd.input;
      if (cmd.constructor.name === "ListHostedZonesByNameCommand")
        return {
          HostedZones: [
            { Id: "/hostedzone/Z1234", Name: "example.test.", Config: { PrivateZone: false } },
          ],
        };
      expect(arg.HostedZoneId).toBe("Z1234");
      if (cmd.constructor.name === "ListResourceRecordSetsCommand") {
        const record = sets.get(key(arg.StartRecordName, arg.StartRecordType));
        return { ResourceRecordSets: record ? [structuredClone(record)] : [] };
      }
      expect(cmd.constructor.name).toBe("ChangeResourceRecordSetsCommand");
      const staged = new Map(sets);
      for (const change of arg.ChangeBatch.Changes) {
        const record = change.ResourceRecordSet,
          id = key(record.Name, record.Type);
        if (change.Action === "DELETE") {
          if (JSON.stringify(staged.get(id)) !== JSON.stringify(record))
            throw new Error("Concurrent DNS change");
          staged.delete(id);
        } else {
          expect(change.Action).toBe("CREATE");
          if (staged.has(id)) throw new Error("Concurrent DNS change");
          staged.set(id, structuredClone(record));
        }
      }
      sets.clear();
      for (const [id, record] of staged) sets.set(id, record);
      return {};
    });
    const client = awsDnsClient({
      roleArn: "arn:aws:iam::111122223333:role/Test",
      region: "us-east-1",
      externalId: "fixture",
    });
    const provider = cloudAccountDnsProvider("aws-compute");
    const access = { cloudDns: { ...client, organizationId: "one" } };
    expect(await provider.findZone(access, "www.example.test")).toMatchObject({ id: zone });
    const input = {
      name: "www.example.test",
      type: "CNAME" as const,
      content: "target.example.test",
      ttl: 60,
    };
    const saved = await provider.upsertRecord(access, zone, input);
    expect(isOpenshipManaged(saved)).toBe(true);
    expect(sets.size).toBe(2);
    expect(sets.get(key(input.name, input.type))?.ResourceRecords).toEqual([
      { Value: "target.example.test." },
    ]);
    const writes = () =>
      send.mock.calls.filter(([cmd]) => cmd.constructor.name === "ChangeResourceRecordSetsCommand")
        .length;
    await provider.upsertRecord(access, zone, input);
    expect(writes()).toBe(1);
    const [savedAgain] = await provider.listRecords(access, zone, {
      name: input.name,
      type: input.type,
    });
    expect(savedAgain).toEqual(saved);
    await provider.deleteRecord({ cloudDns: { ...client, organizationId: "two" } }, zone, saved.id);
    expect(writes()).toBe(1);
    await provider.upsertRecord(access, zone, { ...input, ttl: 120 });
    const before = await client.get(zone, input.name, input.type);
    const externalEdit = sets.get(key(input.name, input.type))!;
    externalEdit.TTL = 400;
    await expect(
      client.replace(zone, input.name, input.type, before, { ...before, values: [] }),
    ).rejects.toThrow("Concurrent");
    expect(sets.size).toBe(2);
    await provider.deleteRecord(access, zone, saved.id);
    expect(sets.size).toBe(0);

    const txt = {
      type: "TXT" as const,
      name: input.name,
      content: "first",
      ttl: 600,
      append: true as const,
    };
    const first = await provider.upsertRecord(access, zone, txt);
    const second = await provider.upsertRecord(
      access,
      zone,
      { ...txt, content: "second", ttl: 60 },
      dnsRecordSnapshot([first]),
    );
    expect(second.ttl).toBe(first.ttl);
    expect(sets.get(key(txt.name, txt.type))?.ResourceRecords).toHaveLength(2);
  });

  it("uses Azure ETags for shared TXT sets and sends only the signed certificate back from DNS-01", async () => {
    const org = await seedOrg();
    const name = "_acme-challenge.mail.example.test";
    let version = 0;
    let properties = {
      TTL: 900,
      metadata: { owner: "customer" } as Record<string, string>,
      TXTRecords: [{ value: ["external text"] }],
    };
    let rejectWrite = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
      const url = new URL(String(u));
      if (url.origin === "https://login.microsoftonline.com")
        return Response.json({ access_token: "fixture-access" });
      expect(url.origin).toBe("https://management.azure.com");
      expect(url.pathname).toContain(
        "/resourceGroups/qa/providers/Microsoft.Network/dnsZones/example.test/TXT/_acme-challenge.mail",
      );
      if (init?.method === "GET") return Response.json({ etag: String(version), properties });
      expect(init?.method).toBe("PUT");
      expect(new Headers(init?.headers).get("If-Match")).toBe(String(version));
      if (rejectWrite)
        return Response.json(
          { error: { code: "PreconditionFailed", message: "private upstream diagnostic" } },
          { status: 412 },
        );
      version++;
      properties = JSON.parse(String(init?.body)).properties;
      return new Response(null, { status: 200 });
    });
    const client = azureDnsClient({
      tenant: crypto.randomUUID(),
      subscription: crypto.randomUUID(),
      client: crypto.randomUUID(),
      group: "qa",
      secret: "fixture",
    });
    const manager = {
      credentialId: "azure-fixture",
      provider: cloudAccountDnsProvider("azure-compute"),
      credentials: { cloudDns: { ...client, organizationId: org.organizationId } },
      zone: { id: "example.test", name: "example.test", status: "active" },
    };
    vi.spyOn(Resolver.prototype, "resolveTxt").mockImplementation(async (hostname) => {
      expect(hostname).toBe(name);
      return properties.TXTRecords.map((v) => v.value);
    });
    const order = {
      directoryUrl: "https://acme.example.test/directory",
      createAccountKey: async () => "fixture account key",
      prepare: async () => ({
        record: { name, value: "challenge-digest" },
        expiresAt: new Date().toISOString(),
        state: "private order",
      }),
      complete: vi.fn(async () => ({ certPem: "signed chain", keyPem: "certificate key" })),
    };
    const result = await issueManagedDnsCertificate(
      org.organizationId,
      "*.mail.example.test",
      manager,
      order,
    );
    expect(order.complete).toHaveBeenCalledWith(
      "*.mail.example.test",
      "fixture account key",
      "private order",
    );
    expect(result).toEqual({ certPem: "signed chain", keyPem: "certificate key" });
    expect(properties).toEqual({
      TTL: 900,
      metadata: { owner: "customer" },
      TXTRecords: [{ value: ["external text"] }],
    });
    expect(version).toBe(2);
    rejectWrite = true;
    await expect(
      manager.provider.upsertRecord(manager.credentials, manager.zone.id, {
        name,
        type: "TXT",
        append: true,
        content: "second",
      }),
    ).rejects.toThrow("412 (PreconditionFailed)");
    expect(version).toBe(2);
  });

  it("exposes a saved cloud account to DNS only while its workspace opts in", async () => {
    const { organizationId: orgId } = await seedOrg();
    const account = await repos.credential.create({
      organizationId: orgId, name: "Production", provider: "aws-compute", secretsEnc: "", publicFields: {},
    });
    expect(await dnsConnections.getCredential(orgId, account.id)).toBeNull();
    expect(await dnsConnections.listCredentials(orgId)).toEqual([]);
    await repos.credential.update(orgId, account.id, { publicFields: { manageDns: "on" } });
    expect(await dnsConnections.getCredential(orgId, account.id)).toMatchObject({ id: account.id });
    expect(await dnsConnections.listCredentials(orgId)).toHaveLength(1);
    await repos.credential.update(orgId, account.id, { publicFields: { manageDns: "off" } });
    expect(await dnsConnections.getCredential(orgId, account.id)).toBeNull();
    expect(await repos.credential.findById(orgId, account.id)).toBeDefined();
  });

  it("validates the resource group before requesting an Azure token", () => {
    for (const group of [".", "..", "sub/other"]) {
      expect(() =>
        azureDnsClient({
          tenant: crypto.randomUUID(),
          subscription: crypto.randomUUID(),
          client: crypto.randomUUID(),
          group,
          secret: "fixture",
        }),
      ).toThrow();
    }
  });
});
