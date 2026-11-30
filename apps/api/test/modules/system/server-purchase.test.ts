import { beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";
import { openServerPurchase } from "../../../src/modules/system/server-purchase.routes";

const admin = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/lib/organization-authorization", () => ({
  requireOrganizationAdmin: admin,
}));
const ctx = { organizationId: "org-a", userId: "owner", sessionKind: "cookie" } as ExecutionContext;
const url = "https://provider.example/purchase#grant_" + "a".repeat(43);
const adapter = {
  catalog: vi.fn(async () => ({
    id: "regional",
    label: "Regional",
    regions: [{ id: "east", label: "East" }],
    checkout: { origin: "https://provider.example", path: "/purchase", tokenPrefix: "grant_" },
  })),
  open: vi.fn(async () => url),
};
const selection = { provider: "regional", region: "east" };
beforeEach(() => {
  vi.clearAllMocks();
});
it("binds a listed destination to the browser organization and checks the provider handoff", async () => {
  expect(await openServerPurchase([adapter], ctx, selection)).toEqual({
    organizationId: "org-a",
    ...selection,
    url,
  });
  expect(adapter.open).toHaveBeenCalledWith(ctx, "east");
  adapter.open.mockResolvedValueOnce(url.replace("provider.example", "other.example"));
  await expect(openServerPurchase([adapter], ctx, selection)).rejects.toThrow(
    "invalid purchase link",
  );
});
it("rejects unavailable regions and providers before creating a purchase", async () => {
  for (const input of [
    { ...selection, region: "west" },
    { ...selection, provider: "unregistered" },
  ])
    await expect(openServerPurchase([adapter], ctx, input)).rejects.toMatchObject({
      code: "SERVER_DESTINATION_UNAVAILABLE",
    });
  await expect(openServerPurchase([], ctx, selection)).rejects.toMatchObject({
    code: "SERVER_DESTINATION_UNAVAILABLE",
  });
  expect(adapter.open).not.toHaveBeenCalled();
});
it("requires an authorized human browser before reading a provider or opening a checkout", async () => {
  await expect(
    openServerPurchase([adapter], { ...ctx, sessionKind: "bearer" }, selection),
  ).rejects.toMatchObject({ code: "BROWSER_SESSION_REQUIRED" });
  admin.mockRejectedValueOnce(new Error("Missing role"));
  await expect(openServerPurchase([adapter], ctx, selection)).rejects.toThrow("Missing role");
  expect(adapter.catalog).not.toHaveBeenCalled();
  expect(adapter.open).not.toHaveBeenCalled();
});
