import { Hono } from "hono";
import { ProviderBillingOperations as ops, ProviderBillingPaths as paths } from "@repo/contracts";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { operationContext, operationData } from "../../lib/operation-context";
import { secureRouter } from "../../lib/secure-router";

export const providerBillingRoutes = new Hono();
const r = secureRouter(providerBillingRoutes, { module: "billing", basePath: "/api/billing" });
r.get(
  "/provider-reports" satisfies typeof paths.listProviderBilling,
  {
    tag: "billing:read",
    authorizationHandledByOperation: true,
    query: ops.listProviderBilling.input,
    mcp: {
      description:
        "Read this workspace’s imported provider costs and invoice summaries for a month.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({
      data: await operationData(
        c,
        getPlatformKernel().billing.listProviderBilling(operationContext(c), {
          month: c.req.query("month") ?? "",
          ...(c.req.query("scopes") === "all" ? { scopes: "all" as const } : {}),
        }),
      ),
    });
  },
);
r.post(
  "/provider-reports/import" satisfies typeof paths.importProviderBilling,
  {
    tag: "billing:admin",
    authorizationHandledByOperation: true,
    body: ops.importProviderBilling.input,
    auditHandledByOperation: true,
    rateLimit: "billing-portal",
    mcpExcluded:
      "Provider billing imports require the administrator to choose an opted-in account and reporting month.",
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({
      data: await operationData(
        c,
        getPlatformKernel().billing.importProviderBilling(operationContext(c), await c.req.json()),
      ),
    });
  },
);
