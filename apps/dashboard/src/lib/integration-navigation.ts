import { usesVmAuthorization, type CloudAccountProvider } from "@repo/core";

type ConnectionOrigin = "providers" | "migration";

export function integrationSettingsHref(provider?: string, view?: "add", from?: ConnectionOrigin) {
  const params = new URLSearchParams({ tab: "connections" });
  if (provider) params.set("provider", provider);
  if (provider && view) params.set("view", view);
  if (provider && from) params.set("from", from);
  return "/settings?" + params;
}

export const CLOUD_ACCOUNTS_HREF = integrationSettingsHref() + "#cloud-accounts";

export function integrationAccountHref(
  provider: string,
  account: string,
  options?: { from?: ConnectionOrigin; view?: "repair" },
) {
  const query = new URLSearchParams({ account });
  if (options?.view) query.set("view", options.view);
  return integrationSettingsHref(provider, undefined, options?.from) + "&" + query;
}

export function providerHref(
  provider?: string,
  account?: string,
  resource?: string,
  deleting = false,
) {
  const path = provider ? "/providers/" + encodeURIComponent(provider) : "/providers";
  const query = new URLSearchParams();
  if (account) query.set("account", account);
  if (resource) query.set("resource", resource);
  if (resource && deleting) query.set("action", "delete");
  return query.size ? path + "?" + query : path;
}

// The provider landing page opens a sole account. Keep its full account list and history addressable.
export function providerAccountsHref(provider: string) {
  return providerHref(provider) + "?view=accounts";
}

export function providerComputeHref(provider: CloudAccountProvider, query = new URLSearchParams()) {
  const path = providerHref(provider) + "/compute";
  return query.size ? path + "?" + query : path;
}

/** A VM-scoped grant is acquired during server setup, including on first use. */
export function addProviderAccountHref(provider: string, intent?: "create") {
  return usesVmAuthorization(provider)
    ? providerComputeHref(provider, new URLSearchParams(intent ? { intent } : {}))
    : integrationSettingsHref(provider, "add", "providers");
}

export function accountResourceHref(provider: CloudAccountProvider, credentialId: string) {
  const query = new URLSearchParams({ credentialId, from: "account" });
  return providerComputeHref(provider, query);
}
