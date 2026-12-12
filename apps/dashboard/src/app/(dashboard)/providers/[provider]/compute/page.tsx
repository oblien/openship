import { notFound } from "next/navigation";
import { CLOUD_ACCOUNT_PROVIDER_IDS } from "@repo/core";
import { ComputeDestinations } from "@/components/providers/ComputeDestinations";

export default async function ProviderComputePage({
  params,
  searchParams,
}: {
  params: Promise<{ provider: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ provider: slug }, query] = await Promise.all([params, searchParams]);
  const provider = CLOUD_ACCOUNT_PROVIDER_IDS.find((id) => id === slug);
  if (!provider) notFound();
  return (
    <ComputeDestinations
      initialProvider={provider}
      fromAccount={query.from === "account"}
      fromServers={query.from === "servers"}
      initialResource={typeof query.resource === "string" ? query.resource : undefined}
      initialCredential={typeof query.credentialId === "string" ? query.credentialId : undefined}
      initialRegion={
        typeof query.region === "string" && /^[a-z0-9-]{1,32}$/.test(query.region)
          ? query.region
          : undefined
      }
      initialIntent={
        query.intent === "create" || query.intent === "connect" ? query.intent : undefined
      }
    />
  );
}
