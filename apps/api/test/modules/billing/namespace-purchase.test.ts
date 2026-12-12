import { beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";
import {
  issuePurchaseTicket,
  namespacePurchase,
} from "@repo/platform/engine/modules/billing/namespace-purchase";

const f = vi.hoisted(() => ({ permitted: vi.fn(), owner: vi.fn(), checkout: vi.fn() }));
vi.mock("@repo/platform/engine/config/env", () => ({
  env: { BETTER_AUTH_SECRET: "test-fixture-key-for-namespace-purchase" },
}));
vi.mock("@repo/platform/engine/lib/authorization", () => ({ checkPermission: f.permitted }));
vi.mock("@repo/platform/engine/lib/cloud-workspace-scope", () => ({ cloudBillingOwner: f.owner }));
vi.mock("@repo/platform/engine/modules/billing/billing.service", () => ({
  assertBillingEnabled() {},
  createCheckoutSession: f.checkout,
}));

const ctx = { organizationId: "studio", userId: "member" } as ExecutionContext;
const namespace = "os-studio";
let authorization: string;
const run = (body: object, auth = authorization) =>
  namespacePurchase(auth, async () => ({ namespace, ...body }));
beforeEach(async () => {
  vi.clearAllMocks();
  f.permitted.mockResolvedValue(true);
  f.owner.mockResolvedValue({ workspace: { id: "studio-host", planTierId: "free" }, namespace });
  f.checkout.mockResolvedValue({
    checkoutUrl: "https://checkout.stripe.com/c/pay/test",
    checkoutId: "bco_fixture",
  });
  authorization = "Bearer " + (await issuePurchaseTicket(ctx, "studio-host", namespace));
});

it.each([
  { offer: "starter", size: { vcpus: 2, memoryMb: 8192, diskGb: 128 } },
  { custom: { vcpus: 2, memoryMb: 8192, diskGb: 128 } },
])("quotes and buys with the original terms and idempotency key", async (selection) => {
  const price = await run({ selection });
  expect(price).toHaveProperty("monthlyCents");
  expect(f.checkout).not.toHaveBeenCalled();
  expect(await run({ selection, quote: price })).toEqual({ checkoutId: "bco_fixture" });
  await run({ selection, quote: price });
  expect(f.checkout.mock.calls[0]).toEqual(f.checkout.mock.calls[1]);
  expect(f.checkout.mock.calls[0][0]).toEqual({ userId: "member", organizationId: "studio" });
  expect(f.checkout.mock.calls[0][4]).toBe("studio-host");
  expect(f.checkout.mock.calls[0].slice(6)).toEqual([undefined, undefined, "oblien-portal"]);
  expect(f.permitted).toHaveBeenLastCalledWith("member", "studio", {
    resourceType: "billing",
    resourceId: "*",
    action: "admin",
  });
});
it("requires the exact quoted price and namespace, and current billing permission", async () => {
  const selection = { offer: "starter", size: { vcpus: 2, memoryMb: 8192, diskGb: 128 } };
  const price = await run({ selection });
  await expect(run({ selection, quote: { ...price, monthlyCents: 1 } })).rejects.toMatchObject({
    statusCode: 409,
  });
  await expect(run({ selection, namespace: "another" })).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    run({ selection: { ...selection, size: { ...selection.size, vcpus: 1 } } }),
  ).rejects.toMatchObject({ statusCode: 409 });
  f.permitted.mockResolvedValue(false);
  await expect(run({ selection, quote: price })).rejects.toMatchObject({ statusCode: 403 });
  expect(f.checkout).not.toHaveBeenCalled();
});
it("rejects a replaced workspace, expired or invalid ticket, and client checkout overrides", async () => {
  const selection = { offer: "starter", size: { vcpus: 2, memoryMb: 8192, diskGb: 128 } };
  await expect(run({ selection, successUrl: "https://other.example" })).rejects.toMatchObject({
    statusCode: 400,
  });
  f.owner.mockResolvedValue({ workspace: { id: "another", planTierId: "free" }, namespace });
  await expect(run({ selection })).rejects.toMatchObject({ statusCode: 403 });
  const body = vi.fn();
  await expect(namespacePurchase("Bearer invalid", body)).rejects.toMatchObject({
    statusCode: 403,
  });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(Date.now() + 33 * 60000);
    await expect(namespacePurchase(authorization, body)).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    vi.useRealTimers();
  }
  expect(body).not.toHaveBeenCalled();
  expect(f.checkout).not.toHaveBeenCalled();
});
