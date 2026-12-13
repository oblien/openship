import { redirect } from "next/navigation";
import { COMPUTE_PROVIDER_IDS } from "@repo/core";
import { providerComputeHref, providerHref } from "@/lib/integration-navigation";

// Bookmarks from before compute moved to the provider workspace.
export default async function LegacyDestinationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const provider =
    COMPUTE_PROVIDER_IDS.find((id) => id === params.provider) ??
    (params.kind === "worker" ? "cloudflare" : undefined);
  const query = new URLSearchParams();
  for (const key of ["credentialId", "resource", "intent", "region", "from"]) {
    if (typeof params[key] === "string") query.set(key, params[key]);
  }
  if (provider) {
    if (!query.has("from") && params.provider) query.set("from", "servers");
    redirect(providerComputeHref(provider, query));
  }
  redirect(
    providerHref(
      undefined,
      query.get("credentialId") ?? undefined,
      query.get("resource") ?? undefined,
    ),
  );
}
