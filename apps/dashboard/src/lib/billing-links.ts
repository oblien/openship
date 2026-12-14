export interface BillingLinkScope {
  workspaceId?: string | null;
  organizationId?: string | null;
}

/** Unscoped plan browsing must not select an existing subscription. */
export function isNewCloudPurchase({ tab, workspaceId, newServer, checkoutReturn }: {
  tab: string | undefined;
  workspaceId?: string;
  newServer: boolean;
  checkoutReturn: boolean;
}) {
  return tab === "plans" && (newServer || !workspaceId) && !checkoutReturn;
}

/** Preserve checkout reconciliation and organization scope through entry redirects. */
export function billingTabHref(tab: "overview" | "plans" | "payment", query: Record<string, string | string[] | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) params.append(key, item);
  }
  const search = params.toString();
  return `/billing/${tab}${search ? `?${search}` : ""}`;
}

/** Keep the chosen subscription and organization through billing navigation. */
export function scopedBillingHref(path: string, { workspaceId, organizationId }: BillingLinkScope = {}) {
  const url = new URL(path, "https://openship.invalid");
  // A new purchase must never inherit the server currently being inspected.
  if (url.searchParams.get("newServer") === "1") url.searchParams.delete("workspaceId");
  else if (workspaceId) url.searchParams.set("workspaceId", workspaceId);
  if (organizationId) url.searchParams.set("organizationId", organizationId);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function newServerBillingHref(organizationId?: string | null, purchase?: {
  planId?: string; interval?: "monthly" | "annual"; startCheckout?: boolean; checkoutIntent?: string; checkoutAttempt?: string; referralCode?: string;
}) {
  const params = new URLSearchParams({ newServer: "1" });
  if (purchase?.planId) params.set("plan", purchase.planId);
  if (purchase?.interval) params.set("interval", purchase.interval);
  if (purchase?.startCheckout) params.set("startCheckout", "1");
  if (purchase?.checkoutIntent) params.set("checkoutIntent", purchase.checkoutIntent);
  if (purchase?.checkoutAttempt) params.set("checkoutAttempt", purchase.checkoutAttempt);
  if (purchase?.referralCode) params.set("ref", purchase.referralCode);
  return scopedBillingHref(`/billing/plans?${params}`, { organizationId });
}

export function workspaceBillingHref(path: string, workspaceId?: string | null) {
  return scopedBillingHref(path, { workspaceId });
}

export function mailDashboardHref(serviceId?: string, organizationId?: string | null, product?: "sending" | "mailboxes" | "dedicated") {
  const query = new URLSearchParams({ hosting: "cloud" });
  if (serviceId) query.set("serviceId", serviceId);
  else if (product === "dedicated") query.set("mailView", product);
  else if (product) query.set("mailProduct", product);
  return scopedBillingHref(`/emails?${query}`, { organizationId });
}

export type PlanDetailTab = "overview" | "usage" | "payment" | "activity" | "topups";

export type PlanResource = ({ pool: string } | { product: "email"; serviceId?: string }) & {
  organizationId?: string;
};

/** Keep the purchased resource selected through tab navigation and billing returns. */
export function planResourceHref(resource: PlanResource, tab?: PlanDetailTab, params?: URLSearchParams) {
  const query = new URLSearchParams(params);
  query.delete("workspaceId");
  query.delete("newServer");
  if ("pool" in resource) {
    query.delete("product");
    query.delete("serviceId");
    query.set("pool", resource.pool);
  } else {
    query.delete("pool");
    query.set("product", resource.product);
    if (resource.serviceId) query.set("serviceId", resource.serviceId);
    else query.delete("serviceId");
  }
  if (resource.organizationId) query.set("organizationId", resource.organizationId);
  if (tab && tab !== "overview") query.set("tab", tab);
  else query.delete("tab");
  return `/resources?${query}`;
}
