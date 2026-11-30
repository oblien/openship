import { Hono } from "hono";
import { Type } from "@sinclair/typebox";
import {
  AppError,
  serverCheckoutLink,
  serverDestination,
  type ServerPurchaseProvider,
} from "@repo/core";
import type { ExecutionContext } from "@repo/platform";
import { requireOrganizationAdmin } from "@repo/platform/engine/lib/organization-authorization";
import { operationContext } from "../../lib/operation-context";
import { secureRouter } from "../../lib/secure-router";

export interface ServerPurchaseAdapter {
  catalog(ctx: ExecutionContext): Promise<ServerPurchaseProvider | null>;
  open(ctx: ExecutionContext, region: string): Promise<string>;
}

async function offers(adapters: readonly ServerPurchaseAdapter[], ctx: ExecutionContext) {
  const items = await Promise.all(
    adapters.map(async (adapter) => ({ adapter, provider: await adapter.catalog(ctx) })),
  );
  return items.flatMap(({ adapter, provider }) =>
    provider?.regions.length ? [{ adapter, provider }] : [],
  );
}

export async function openServerPurchase(
  adapters: readonly ServerPurchaseAdapter[],
  ctx: ExecutionContext,
  input: { provider: string; region: string },
) {
  if (ctx.sessionKind !== "cookie" || ctx.principalKind || ctx.tokenScope)
    throw new AppError(
      "Open checkout from the signed-in dashboard.",
      403,
      "BROWSER_SESSION_REQUIRED",
    );
  await requireOrganizationAdmin(ctx);
  const catalog = await offers(adapters, ctx);
  const entry = catalog.find((item) => item.provider.id === input.provider);
  const selected = entry && serverDestination([entry.provider], input);
  if (!entry || !selected)
    throw new AppError(
      "This purchase destination is unavailable.",
      409,
      "SERVER_DESTINATION_UNAVAILABLE",
    );
  const url = serverCheckoutLink(
    entry.provider.checkout,
    await entry.adapter.open(ctx, selected.region.id),
  );
  return {
    organizationId: ctx.organizationId,
    provider: entry.provider.id,
    region: selected.region.id,
    url: url.href,
  };
}

/** Register an adapter only once its paid-order handler can provision a connected Server. */
export function serverPurchaseRoutes(adapters: readonly ServerPurchaseAdapter[] = []) {
  const r = secureRouter(new Hono(), { module: "system", basePath: "/api/system" });
  r.get(
    "/servers/purchase-providers",
    {
      tag: "server:read",
      collection: true,
      mcp: {
        description:
          "List server providers and regions available for purchase by this organization.",
      },
    },
    async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({
        data: (await offers(adapters, operationContext(c))).map((item) => item.provider),
      });
    },
  );
  r.post(
    "/servers/purchase-link",
    {
      tag: "billing:admin",
      rateLimit: "billing-portal",
      collection: true,
      mcpExcluded: "Single-use hosted purchase handoff from the signed-in organization dashboard.",
      body: Type.Object(
        {
          provider: Type.String({ minLength: 1, maxLength: 80 }),
          region: Type.String({ minLength: 1, maxLength: 80 }),
        },
        { additionalProperties: false },
      ),
    },
    async (c) => {
      const data = await openServerPurchase(adapters, operationContext(c), await c.req.json());
      c.header("Cache-Control", "no-store");
      return c.json({ data });
    },
  );
  return r.hono;
}
