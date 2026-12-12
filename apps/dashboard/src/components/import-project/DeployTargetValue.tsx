"use client";

import Link from "next/link";

import { useI18n } from "@/components/i18n-provider";
import type { Dictionary } from "@/i18n";
import { describeBuildTarget } from "./deploy-target-label";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";

/**
 * WHERE this deploy lands, as a value for a details row — and a LINK to the machine when it is
 * one of yours. Shared by deployment details and deployment configuration.
 *
 * Only a server target links. Openship Cloud has no per-instance page to open, and `local` is the
 * box the dashboard is already running on — a link to "here" is a dead end dressed as an action.
 */
export function DeployTargetValue({
  config,
  className,
}: {
  config: Parameters<typeof describeBuildTarget>[0] & { serverId?: string };
  /** Applied to the text itself, so a caller can keep its own truncation. */
  className?: string;
}) {
  const { t } = useI18n();
  const label = describeBuildTarget(config, t as Dictionary);

  if (config.deployTarget === "aws" || config.deployTarget === "cloudflare") {
    return (
      <span className={`inline-flex items-center gap-2 ${className ?? ""}`}>
        <InfrastructureProviderLogo providerId={config.deployTarget} className="size-5" />
        {label}
      </span>
    );
  }

  if (config.deployTarget !== "server" || !config.serverId) {
    return <span className={className}>{label}</span>;
  }

  return (
    <Link
      href={`/servers/${config.serverId}`}
      // Underline on hover only: this sits in a dense read-only details list, and a permanently
      // underlined value would read as the emphasis of the panel rather than as one row of it.
      className={`transition-colors hover:text-primary hover:underline ${className ?? ""}`}
      title={label}
    >
      {label}
    </Link>
  );
}

export default DeployTargetValue;
