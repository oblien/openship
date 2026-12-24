import "./_setup-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The provider primitives and the SSH-backed state reads are covered elsewhere;
// this file guards ONLY the mail→provider mapping and the ack-on-success rule.
const planRecords = vi.fn().mockResolvedValue({ status: "none", records: [] });
const applyReviewedRecords = vi.fn();
vi.mock("@repo/platform/engine/modules/dns/dns-credential.service", () => ({
  planRecords: (...a: unknown[]) => planRecords(...a),
  applyReviewedRecords: (...a: unknown[]) => applyReviewedRecords(...a),
}));

const getPublishableDomainDns = vi.fn();
const acknowledgeDomainDns = vi.fn().mockResolvedValue(undefined);
vi.mock("@repo/platform/engine/modules/mail/admin/domain-dns.service", () => ({
  getPublishableDomainDns: (...a: unknown[]) => getPublishableDomainDns(...a),
  acknowledgeDomainDns: (...a: unknown[]) => acknowledgeDomainDns(...a),
}));

const { configureMailDomainDns } = await import(
  "../../../src/modules/mail/admin/domain-dns-provider.service"
);

const actor = { organizationId: "org_1", userId: "user_1", serverId: "srv_1" };
const plan = { ...actor, action: "plan", credentialId: "connection_1" } as const;
const apply = { ...actor, action: "apply", planId: "review_1" } as const;
const recordSet = (over: Record<string, unknown> = {}) => ({
  mx: { type: "MX", name: "example.com", value: "mail.example.com", priority: 10 },
  spf: { type: "TXT", name: "example.com", value: "v=spf1 mx -all" },
  dmarc: { type: "TXT", name: "_dmarc.example.com", value: "v=DMARC1; p=none" },
  ...over,
});

const state = (records: Record<string, unknown>) => ({
  records,
  acknowledgedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("mail domain DNS plan/apply mapping", () => {
  beforeEach(() => {
    planRecords.mockClear();
    applyReviewedRecords.mockReset();
    getPublishableDomainDns.mockReset();
    acknowledgeDomainDns.mockClear();
  });

  it("maps the persisted record set to provider inputs, carrying MX priority", async () => {
    getPublishableDomainDns.mockResolvedValue(state(recordSet()));

    await configureMailDomainDns(plan, "example.com");

    expect(planRecords).toHaveBeenCalledTimes(1);
    const [org, domain, inputs] = planRecords.mock.calls[0] as [string, string, any[]];
    expect(org).toBe("org_1");
    expect(domain).toBe("example.com");
    // MX must keep its preference — Cloudflare rejects an MX create without one.
    expect(inputs).toContainEqual({
      type: "MX",
      name: "example.com",
      content: "mail.example.com",
      priority: 10,
    });
    expect(inputs).toContainEqual({ type: "TXT", name: "example.com", content: "v=spf1 mx -all" });
    expect(inputs).toContainEqual({
      type: "TXT",
      name: "_dmarc.example.com",
      content: "v=DMARC1; p=none",
    });
  });

  it("includes DKIM only when a key has been generated for the domain", async () => {
    getPublishableDomainDns.mockResolvedValue(
      state(
        recordSet({
          dkim: { type: "TXT", name: "dkim._domainkey.example.com", value: "v=DKIM1; p=MIGf" },
        }),
      ),
    );

    await configureMailDomainDns(plan, "example.com");
    const inputs = (planRecords.mock.calls[0] as any[])[2] as any[];
    expect(inputs.some((r) => r.name === "dkim._domainkey.example.com")).toBe(true);
  });

  it("omits DKIM when no key exists — no empty record is planned", async () => {
    getPublishableDomainDns.mockResolvedValue(
      state(recordSet({ dkim: { type: "TXT", name: "dkim._domainkey.example.com", value: "" } })),
    );

    await configureMailDomainDns(plan, "example.com");
    const inputs = (planRecords.mock.calls[0] as any[])[2] as any[];
    expect(inputs.some((r) => r.name === "dkim._domainkey.example.com")).toBe(false);
  });

  it("threads the relay send-hop extraRecords through", async () => {
    getPublishableDomainDns.mockResolvedValue(
      state(
        recordSet({
          extraRecords: [
            { type: "CNAME", name: "abc._domainkey.example.com", value: "abc.dkim.amazonses.com" },
          ],
        }),
      ),
    );

    await configureMailDomainDns(plan, "example.com");
    const inputs = (planRecords.mock.calls[0] as any[])[2] as any[];
    expect(inputs).toContainEqual({
      type: "CNAME",
      name: "abc._domainkey.example.com",
      content: "abc.dkim.amazonses.com",
      proxied: false,
    });
  });

  it("uses a scoped preview and unproxied mail hosts without resuming the primary install", async () => {
    getPublishableDomainDns.mockResolvedValue({ primary: true, records: recordSet({
      a: { type: "A", name: "mail.example.com", value: "192.0.2.10" },
    }) });
    applyReviewedRecords.mockResolvedValue({ provisioned: true, records: [] });
    await configureMailDomainDns(plan, "example.com");
    const [org, hostname, records, scope, connection] = planRecords.mock.calls[0];
    expect(scope).toMatchObject({ userId: actor.userId, serverId: actor.serverId });
    expect(connection).toBe(plan.credentialId);
    expect(records[0]).toEqual({ type: "A", name: "mail.example.com", content: "192.0.2.10", proxied: false });
    await configureMailDomainDns(apply, "example.com");
    expect(applyReviewedRecords).toHaveBeenCalledWith(org, hostname, records, scope, apply.planId);
    expect(acknowledgeDomainDns).not.toHaveBeenCalled();
  });

  it("rejects out-of-domain state before looking up a connection", async () => {
    getPublishableDomainDns.mockResolvedValue(state(recordSet({
      extraRecords: [{ type: "TXT", name: "notexample.com", value: "unrelated" }],
    })));
    await expect(configureMailDomainDns(plan, "example.com")).rejects.toThrow("outside");
    expect(planRecords).not.toHaveBeenCalled();
  });

  it("plans nothing for a domain with no saved DNS state", async () => {
    getPublishableDomainDns.mockResolvedValue(null);

    await configureMailDomainDns(plan, "example.com");
    expect((planRecords.mock.calls[0] as any[])[2]).toEqual([]);
  });

  it("clears the manual banner (acks) only when apply fully succeeds", async () => {
    getPublishableDomainDns.mockResolvedValue(state(recordSet()));
    applyReviewedRecords.mockResolvedValue({ provisioned: true, records: [] });

    await configureMailDomainDns(apply, "example.com");

    expect(acknowledgeDomainDns).toHaveBeenCalledWith("srv_1", "example.com");
  });

  it("does NOT ack when apply was partial — the banner must stay up", async () => {
    getPublishableDomainDns.mockResolvedValue(state(recordSet()));
    applyReviewedRecords.mockResolvedValue({ provisioned: false, records: [] });

    await configureMailDomainDns(apply, "example.com");

    expect(acknowledgeDomainDns).not.toHaveBeenCalled();
  });

  it("a failed ack does not fail the apply — the records are already live", async () => {
    getPublishableDomainDns.mockResolvedValue(state(recordSet()));
    applyReviewedRecords.mockResolvedValue({ provisioned: true, records: [] });
    acknowledgeDomainDns.mockRejectedValueOnce(new Error("state file gone"));

    await expect(configureMailDomainDns(apply, "example.com")).resolves.toMatchObject({
      provisioned: true,
    });
  });
});
