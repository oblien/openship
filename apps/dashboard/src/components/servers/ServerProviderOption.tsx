import { Icon } from "@repo/ui/icons";
import { InfrastructureProviderLogo } from "./InfrastructureProviderLogo";
import { useI18n } from "@/components/i18n-provider";

export function ServerProviderOption({
  id,
  label,
  buying,
}: {
  id: string;
  label: string;
  buying: boolean;
}) {
  const { t } = useI18n();
  const isOblien = id === "oblien";
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {isOblien ? (
        <InfrastructureProviderLogo providerId="oblien" />
      ) : (
        <Icon name="cloud" aria-hidden="true" className="size-7 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate text-sm font-semibold text-foreground">{label}</span>
      {buying && isOblien && (
        <span className="shrink-0 rounded-md bg-warning-bg px-1.5 py-0.5 text-[11px] font-medium leading-4 text-warning">
          {t.servers.providerPicker.recommended}
        </span>
      )}
    </span>
  );
}
