import { AppError, isAzureAccountId, isAzureResourceGroupName } from "@repo/core";
import { readBoundedResponseText } from "@repo/core/bounded-response";
interface AzureSkuPage {
  nextLink?: string;
  value: {
    resourceType?: string;
    name?: string;
    locations?: string[];
    restrictions?: {
      type: string;
      values?: string[];
      restrictionInfo?: { locations?: string[] };
    }[];
    capabilities?: { name: string; value: string }[];
  }[];
}
export interface AzureAccountOptions {
  tenant: string;
  subscription: string;
  group: string;
  client: string;
  secret: string;
  administratorAccess?: boolean;
}

/** Pagination may supply a query string, never another resource or ARM origin. */
export function azureContinuation(link: string, groupPath: string, collection: string) {
  const next = new URL(link);
  if (
    next.origin !== "https://management.azure.com" ||
    next.pathname.toLowerCase() !== (groupPath + collection).toLowerCase()
  )
    throw new Error("Invalid Azure collection continuation.");
  return next.searchParams;
}
export function azureResourceGroup(options: AzureAccountOptions) {
  const { tenant, subscription, group, client, secret } = options;
  if (
    ![tenant, subscription, client].every(isAzureAccountId) ||
    !isAzureResourceGroupName(group) ||
    !secret
  )
    throw new AppError(
      "Enter the Azure tenant, subscription, resource group and application credentials.",
      400,
    );

  const subscriptionPath = `/subscriptions/${subscription}`;
  const groupPath = subscriptionPath + "/resourceGroups/" + group;
  const origin = "https://management.azure.com";
  const token = async () => {
    const response = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({
        client_id: client,
        client_secret: secret,
        scope: "https://management.azure.com/.default",
        grant_type: "client_credentials",
      }),
    });
    if (!response.ok)
      throw new AppError("Azure rejected the application credentials.", 403, "COMPUTE_AUTH");
    const body = JSON.parse(await readBoundedResponseText(response, 64_000, "Entra token"));
    if (typeof body.access_token !== "string" || !body.access_token)
      throw new Error("Invalid Entra token response.");
    return body.access_token as string;
  };
  let access: Promise<string> | undefined;
  async function request<T>(
    resourcePath: string,
    method = "GET",
    body?: unknown,
    condition?: Record<string, string>,
    limit = 1_048_576,
    readBody = method === "GET",
  ): Promise<T | undefined> {
    const response = await fetch(origin + resourcePath, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        ...condition,
        Authorization: "Bearer " + (await (access ??= token())),
        "Content-Type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (response.status === 404 && (method === "GET" || method === "DELETE")) return;
    if (!response.ok) {
      // Only expose Azure's machine-readable error code. Error descriptions can include template parameters.
      let code: unknown;
      try {
        const failure = await readBoundedResponseText(response, 64_000, "Azure error");
        code = JSON.parse(failure).error?.code;
      } catch {
        // diagnostics-ignore: The HTTP failure below also covers a missing, malformed or oversized provider error body.
      }
      throw new AppError(
        `Azure returned HTTP ${response.status}${typeof code === "string" && /^[\w.-]{1,100}$/.test(code) ? " (" + code + ")" : ""}.`,
        [400, 401, 403, 412, 422].includes(response.status) ? response.status : 502,
        "COMPUTE_AZURE_API",
      );
    }
    if (!readBody || response.status === 204) return;
    return JSON.parse(await readBoundedResponseText(response, limit, "Azure resource")) as T;
  }
  async function verifyOwner(expected: boolean) {
    // ARM identifies the authenticated service principal by its tenant object ID.
    const bearer = await (access ??= token());
    const payload = bearer.split(".")[1];
    const principal: unknown =
      payload && JSON.parse(Buffer.from(payload, "base64url").toString()).oid;
    if (!isAzureAccountId(principal))
      throw new AppError(
        "Azure did not identify the service principal for the permissions check.",
        403,
        "COMPUTE_AZURE_OWNER",
      );
    const path =
      (expected ? subscriptionPath : groupPath) +
      "/providers/Microsoft.Authorization/roleAssignments";
    let query = new URLSearchParams({
      "api-version": "2022-04-01",
      $filter: `atScope() and assignedTo('${principal}')`,
    });
    const ownerRole = "/roledefinitions/8e3af657-a8ff-443c-a75c-2fe8c4bcb635";
    const seen = new Set<string>();
    for (;;) {
      const page = await request<{
        nextLink?: string;
        value: {
          properties: {
            roleDefinitionId: string;
            scope: string;
            condition?: string | null;
          };
        }[];
      }>(path + "?" + query);
      if (!Array.isArray(page?.value))
        throw new AppError(
          "Azure could not read role assignments for this connection.",
          403,
          "COMPUTE_AZURE_OWNER",
        );
      const owner = page.value.some(({ properties: grant }) => {
        const scope = grant.scope.toLowerCase();
        return (
          grant.roleDefinitionId.toLowerCase().endsWith(ownerRole) &&
          (scope === subscriptionPath.toLowerCase() ||
            scope === "/" ||
            scope.startsWith("/providers/microsoft.management/managementgroups/")) &&
          (!expected || !grant.condition)
        );
      });
      if (owner) {
        if (expected) return;
        throw new AppError(
          "Limited access is selected. Remove subscription Owner from this application or use a resource-group Contributor, then verify again.",
          403,
          "COMPUTE_AZURE_OWNER",
        );
      }
      if (!page.nextLink) break;
      if (seen.has(page.nextLink)) throw new Error("Repeated Azure role assignment page.");
      seen.add(page.nextLink);
      query = azureContinuation(page.nextLink, path, "");
    }
    if (expected)
      throw new AppError(
        "Grant the application Owner on the selected Azure subscription, then verify again.",
        403,
        "COMPUTE_AZURE_OWNER",
      );
  }
  function arm<T>(
    path: string,
    method = "GET",
    body?: unknown,
    condition?: Record<string, string>,
  ) {
    return request<T>(groupPath + path, method, body, condition);
  }
  const skuPath = `/subscriptions/${subscription}/providers/Microsoft.Compute/skus`;
  return {
    account: (tenant + groupPath).toLowerCase(),
    arm,
    groupPath,
    subscriptionScope: (tenant + subscriptionPath).toLowerCase(),
    async listBillingInvoices(start: string, end: string, nextLink?: string) {
      const path = "/providers/Microsoft.Billing/billingAccounts/default/billingSubscriptions/" + subscription + "/invoices";
      const params = nextLink ? azureContinuation(nextLink, path, "") : new URLSearchParams();
      params.set("api-version", "2024-04-01");
      params.set("periodStartDate", start);
      params.set("periodEndDate", end);
      return request<{ nextLink?: string; value: { name?: string; properties?: { subscriptionId?: string; invoiceDate?: string; billedAmount?: { value: number; currency: string } } }[] }>(path + "?" + params);
    },
    async queryCost(
      start: string,
      exclusiveEnd: string,
      subscriptionWide: boolean,
      detail: "total" | "usage" | "services" = "total",
      nextLink?: string,
    ) {
      const end = new Date(Date.parse(exclusiveEnd + "T00:00:00Z") - 1000);
      const path = (subscriptionWide ? subscriptionPath : groupPath) + "/providers/Microsoft.CostManagement/query";
      const params = nextLink ? azureContinuation(nextLink, path, "") : new URLSearchParams();
      params.set("api-version", "2025-03-01");
      const dimensions = detail === "usage" ? ["ServiceName", "UnitOfMeasure"] : ["ServiceName"];
      return request<{
        properties: { columns: { name: string }[]; rows: unknown[][]; nextLink?: string };
      }>(
        path + "?" + params,
        "POST",
        {
          type: "ActualCost",
          timeframe: "Custom",
          timePeriod: { from: start + "T00:00:00Z", to: end.toISOString() },
          dataset: {
            granularity: detail === "total" ? "None" : "Daily",
            aggregation: {
              totalCost: { name: "PreTaxCost", function: "Sum" },
              ...(detail === "usage" && { totalUsage: { name: "UsageQuantity", function: "Sum" } }),
            },
            ...(detail !== "total" && {
              grouping: dimensions.map((name) => ({ type: "Dimension", name })),
            }),
          },
        },
        undefined,
        1_048_576,
        true,
      );
    },
    async listSkus(region: string, continuation?: string) {
      if (!/^[a-z0-9-]{1,32}$/.test(region)) throw new AppError("Invalid Azure region.", 400);
      const query = continuation
        ? azureContinuation(continuation, skuPath, "")
        : new URLSearchParams();
      query.set("api-version", "2021-07-01");
      query.set("$filter", "location eq '" + region + "'");
      try {
        return await request<AzureSkuPage>(
          skuPath + "?" + query,
          "GET",
          undefined,
          undefined,
          16 * 1024 * 1024,
        );
      } catch (error) {
        if (
          error instanceof AppError &&
          error.code === "COMPUTE_AZURE_API" &&
          error.statusCode === 403
        )
          throw new AppError(
            "Grant the Azure application Microsoft.Compute/skus/read on this subscription to list regional VM sizes.",
            403,
            "COMPUTE_SIZE_CATALOG",
          );
        throw error;
      }
    },
    async verify() {
      if (!(await arm("?api-version=2021-04-01")))
        throw new AppError(
          "The Azure resource group is unavailable to this connection.",
          403,
          "COMPUTE_AUTH",
        );
      if (options.administratorAccess !== undefined) await verifyOwner(options.administratorAccess);
    },
  };
}
