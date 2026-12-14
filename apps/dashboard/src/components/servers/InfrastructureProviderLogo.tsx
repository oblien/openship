import type { CloudAccountProvider, InfrastructureProviderId } from "@repo/core";
import { AppLogo } from "@/components/AppLogo";
import { cn } from "@/lib/utils";

type ProviderId = InfrastructureProviderId | CloudAccountProvider;
// Branding is presentation data; supported providers still come from capabilities.
// Both Hetzner profiles share a mark, with their network type shown by the selector.
const LOGOS = {
  oblien: "/provider-logos/oblien.svg",
  "hetzner-dedicated": "/provider-logos/hetzner.svg",
  "hetzner-cloud": "/provider-logos/hetzner.svg",
  aws: "/provider-logos/aws.svg",
  cloudflare: "/provider-logos/cloudflare.svg",
  azure: "/provider-logos/azure.svg",
  gcp: "/provider-logos/gcp.png",
  digitalocean: "/provider-logos/digitalocean.svg",
  ovh: "/provider-logos/ovh.svg",
  scaleway: "/provider-logos/scaleway.svg",
  custom: undefined,
} satisfies Record<ProviderId, string | undefined>;

export function hasInfrastructureLogo(id: string): id is ProviderId {
  return Object.hasOwn(LOGOS, id) && id !== "custom";
}

export function InfrastructureProviderLogo({
  providerId,
  large = false,
  className,
}: {
  providerId: ProviderId;
  large?: boolean;
  className?: string;
}) {
  const fullBleed = providerId === "hetzner-cloud" || providerId === "hetzner-dedicated";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden",
        large ? "size-11 rounded-xl" : "size-6 rounded-md",
        providerId === "custom" ? "bg-muted/50" : "bg-white",
        className,
      )}
    >
      <AppLogo
        key={providerId}
        src={LOGOS[providerId]}
        icon="network"
        className={fullBleed ? "size-full" : "size-4/5"}
      />
    </span>
  );
}
