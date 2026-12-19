import { expect, it, vi } from "vitest";
import { mailMarketingPolicy, sendingNamespace } from "@repo/platform/engine/modules/managed-mail/sending-policy";

const org = "org_marketing_test";
const namespace = sendingNamespace(org);

function fixture() {
  const policy = {
    revision: 7, daily: 500, period: 5000, burst: 10, keys: 0, domains: 3,
    periodStart: new Date(Date.now() - 60_000).toISOString(),
    periodEnd: new Date(Date.now() + 60_000).toISOString(),
    marketing: { paused: true, reservedPercent: 30, maxPerSecond: 0 },
  };
  const getPolicy = vi.fn().mockResolvedValue(policy);
  const updatePolicy = vi.fn().mockImplementation(async (_namespace, input) => ({ ...input, revision: input.revision + 1 }));
  return { policy, tenants: { getPolicy, updatePolicy } };
}

it("reads only the selected organization's policy and rejects raw namespace arguments", async () => {
  const { policy, tenants } = fixture();
  await expect(mailMarketingPolicy(tenants, namespace, { action: "pause" })).rejects.toThrow(/organization ID/);
  expect(await mailMarketingPolicy(tenants, org, { action: "status" })).toEqual(policy);
  expect(tenants.getPolicy).toHaveBeenCalledExactlyOnceWith(namespace);
  expect(tenants.updatePolicy).not.toHaveBeenCalled();
});

it("preserves the allowance, revision and transactional reserve when enabling and pausing", async () => {
  const { policy, tenants } = fixture();
  const enable = { action: "enable", subscribe: vi.fn(), rate: 2 } as const;
  const enabled = await mailMarketingPolicy(tenants, org, enable);
  expect(tenants.updatePolicy).toHaveBeenCalledExactlyOnceWith(namespace, {
    ...policy, marketing: { paused: false, maxPerSecond: 2, reservedPercent: 30 },
  });
  tenants.getPolicy.mockResolvedValue(enabled);
  expect(await mailMarketingPolicy(tenants, org, enable)).toEqual(enabled);
  expect(tenants.updatePolicy).toHaveBeenCalledTimes(1);
  await mailMarketingPolicy(tenants, org, { action: "pause" });
  expect(tenants.updatePolicy).toHaveBeenLastCalledWith(namespace, {
    ...enabled, marketing: { paused: true, maxPerSecond: 2, reservedPercent: 30 },
  });
});

it("requires explicit capacity and a current grant before enabling", async () => {
  const { policy, tenants } = fixture();
  for (const rate of [0, -1, 1.5, 8, NaN]) {
    await expect(mailMarketingPolicy(tenants, org, { action: "enable", subscribe: vi.fn(), rate })).rejects.toThrow(/capacity/);
  }
  for (const change of [
    { marketing: undefined }, { periodStart: null }, { periodEnd: new Date(0).toISOString() }, { daily: 0 }, { period: 0 },
  ]) {
    tenants.getPolicy.mockResolvedValue({ ...policy, ...change });
    await expect(mailMarketingPolicy(tenants, org, { action: "enable", subscribe: vi.fn(), rate: 1 })).rejects.toThrow();
  }
  expect(tenants.updatePolicy).not.toHaveBeenCalled();
});

it("does not blindly retry approval over a concurrent policy change", async () => {
  const { tenants } = fixture();
  tenants.updatePolicy.mockRejectedValue(new Error("stale revision"));
  await expect(mailMarketingPolicy(tenants, org, { action: "enable", subscribe: vi.fn(), rate: 2 })).rejects.toThrow("stale revision");
  expect(tenants.updatePolicy).toHaveBeenCalledTimes(1);
});

it.each([30, 45, 60])("changes only the marketing queue duration to %i seconds", async queueSeconds => {
  const { tenants, policy } = fixture();
  const marketing = { ...policy.marketing, maxPerSecond: 2, paused: false, queueSeconds: 40 };
  tenants.getPolicy.mockResolvedValue({ ...policy, marketing });
  const subscribe = vi.fn();
  const command = { action: "enable", subscribe, rate: 2 } as const;
  await mailMarketingPolicy(tenants, org, command);
  expect(subscribe).toHaveBeenCalledWith(namespace);
  expect(tenants.updatePolicy).not.toHaveBeenCalled();
  await mailMarketingPolicy(tenants, org, { ...command, queueSeconds });
  expect(tenants.updatePolicy).toHaveBeenCalledExactlyOnceWith(namespace, {
    ...policy, marketing: { ...marketing, queueSeconds },
  });
});

it("rejects invalid windows and requires a working subscription before approval", async () => {
  const { tenants } = fixture();
  const subscribe = vi.fn().mockRejectedValue(new Error("Webhook limit reached"));
  const command = { action: "enable", rate: 1, subscribe } as const;
  for (const queueSeconds of [29, 61, 45.1, NaN])
    await expect(mailMarketingPolicy(tenants, org, { ...command, queueSeconds })).rejects.toThrow(/queue duration/);
  expect(subscribe).not.toHaveBeenCalled();
  await expect(mailMarketingPolicy(tenants, org, command)).rejects.toThrow(/Webhook limit/);
  expect(tenants.updatePolicy).not.toHaveBeenCalled();
});
