import type { ReactNode } from "react";
import type { CloudAccountProvider } from "@repo/core";
import { InfrastructureProviderLogo } from "./InfrastructureProviderLogo";

export function ProviderSetupHeader({
  id,
  provider,
  label,
  subtitle,
  children,
}: {
  id: string;
  provider: CloudAccountProvider;
  label: string;
  subtitle: string;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b border-border/50 px-5 py-4">
      <div className="flex min-w-0 items-center gap-3">
        <InfrastructureProviderLogo providerId={provider} large />
        <div className="min-w-0">
          <h2 id={id} className="text-[15px] font-semibold text-foreground">
            {label}
          </h2>
          <p className="text-xs text-muted-foreground">{subtitle}</p>
        </div>
      </div>
      {children}
    </header>
  );
}
