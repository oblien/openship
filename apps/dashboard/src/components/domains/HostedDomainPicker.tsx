"use client";

import type { ComponentProps } from "react";
import { useI18n } from "@/components/i18n-provider";
import type { HostingRouteDraft } from "@/context/deployment/types";
import { hostingRouteIssue } from "@/lib/deployment-dns";
import { RoutingCustomDomain } from "./RoutingCustomDomain";

type PickerProps = Pick<ComponentProps<typeof RoutingCustomDomain>,
  "projectId" | "workerCredentialId" | "includedAddress" | "replacementLabel" | "actions" | "disabled" | "compact"
>;

/** The selected connection and the reviewed DNS replacement belong to one
 * hostname. Changing to manual entry drops both, even if the text stays the same. */
export function HostedDomainPicker({
  route, routes, onChange, workerCredentialId, ...props
}: PickerProps & {
  route: HostingRouteDraft;
  routes: HostingRouteDraft[];
  onChange: (route: HostingRouteDraft) => void;
}) {
  const { t } = useI18n();
  const issue = hostingRouteIssue(route, routes);
  const manual = (hostname: string) => onChange({ id: route.id, hostname });
  return (
    <RoutingCustomDomain
      {...props}
      hosted
      workerCredentialId={workerCredentialId}
      hostname={route.hostname ?? ""}
      selectedId={route.dnsCredentialId}
      replacement={route.replacement}
      onManual={() => manual(route.hostname ?? "")}
      onHostnameChange={manual}
      onChoose={(hostname, dnsCredentialId, replacement) =>
        workerCredentialId ? manual(hostname) : onChange({ id: route.id, hostname, dnsCredentialId, replacement })
      }
      fieldError={issue === "duplicate" ? t.autoDns.zonePicker.duplicate :
        route.hostname && issue ? t.projectSettings.hostingDomains.invalidHostname : undefined}
    />
  );
}
