import { ProviderWorkspace } from "@/components/providers/ProviderWorkspace";

export default async function ProviderPage({ params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  return <ProviderWorkspace provider={provider} />;
}
