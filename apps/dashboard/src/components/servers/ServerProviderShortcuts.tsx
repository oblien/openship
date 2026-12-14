import Link from "next/link";
import { providerComputeHref } from "@/lib/integration-navigation";
import { Icon } from "@repo/ui/icons";
import {
  CLOUD_ACCOUNTS,
  VM_PROVIDER_IDS,
  type InfrastructureProviderId,
} from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "./InfrastructureProviderLogo";
import { sshServerProviders, sshServerSetupHref } from "./ssh-server-providers";

const fromServers = new URLSearchParams({ from: "servers" });
const links = [
  ...VM_PROVIDER_IDS.map((id) => {
    const provider = CLOUD_ACCOUNTS[id];
    return {
      id,
      label: "shortName" in provider ? provider.shortName : provider.label,
      title: provider.label,
      href: providerComputeHref(id, fromServers),
    };
  }),
  ...sshServerProviders.map(({ id, name }) => ({
    id,
    label: name,
    title: `${name} · SSH`,
    href: sshServerSetupHref(id),
  })),
];

const tile =
  "flex min-w-0 flex-col items-center gap-2 rounded-xl py-2 text-center text-[11px] font-medium leading-4 tracking-tight text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export function ServerProviderShortcuts({
  selectedSshProvider,
}: {
  selectedSshProvider?: InfrastructureProviderId;
}) {
  const { t } = useI18n();
  return (
    <section className="rounded-2xl bg-card p-4 sm:p-5">
      <h2 className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
        <Icon name="server" aria-hidden="true" className="size-4 text-muted-foreground" />
        {t.servers.providerPicker.cloudProviders}
      </h2>
      <div className="-mx-2 mt-3 grid grid-cols-4 gap-y-1">
        {links.map(({ id, label, title, href }) => (
          <Link
            key={id}
            href={href}
            replace={!!selectedSshProvider}
            title={title}
            aria-current={id === selectedSshProvider ? "page" : undefined}
            className={`${tile} aria-[current=page]:bg-muted aria-[current=page]:text-foreground`}
          >
            <InfrastructureProviderLogo providerId={id} large />
            <span>{label}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}
