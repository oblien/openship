import { providerDeliveryKind, providerForImportKind, type ProviderImportKind } from "@repo/core";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { AppLogo } from "@/components/AppLogo";
import { Icon } from "@repo/ui/icons";
import { deliveryPresentation } from "@/components/topology/model";

export function ImportResourceLogo({ kind }: { kind: ProviderImportKind }) {
  if (kind === "worker" || kind === "pages")
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-muted-foreground">
        <Icon name={kind === "pages" ? "globe" : "cloud"} className="size-5" />
      </span>
    );
  const logo = deliveryPresentation[providerDeliveryKind(kind)].logo;
  if (!logo || logo === "aws")
    return (
      <InfrastructureProviderLogo
        providerId={providerForImportKind(kind)}
        className="size-8 rounded-lg"
      />
    );
  return (
    <AppLogo src={"/provider-logos/" + logo + ".svg"} className="size-8 shrink-0 rounded-lg" />
  );
}
