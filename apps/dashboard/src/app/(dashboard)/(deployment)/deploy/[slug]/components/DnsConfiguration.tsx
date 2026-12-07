"use client";

import React from "react";
import { useI18n } from "@/components/i18n-provider";
import DnsRecordCard from "@/components/domains/DnsRecordCard";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { domainsApi } from "@/lib/api";
import { dnsApi } from "@/lib/api/dns";

interface DnsRecord {
  type: "CNAME" | "A" | "AAAA" | "TXT";
  host: string;
  /** FQDN fallback for providers that reject the zone-relative host. */
  name?: string;
  value: string;
}

interface DnsConfigurationProps {
  domain: string;
  records?: DnsRecord[];
  mode?: "cloud" | "selfhosted";
  /** Hide the internal header when the container already titles the section. */
  showHeader?: boolean;
  /** A persisted domain's id. Pre-add previews can connect a provider, but
   * record writes remain scoped to persisted domains. */
  domainId?: string;
  /** Explicit pre-deploy server; it wins over any previous project deployment. */
  serverId?: string;
  connectionRevision?: number;
  onConnected?: () => void;
  onApplyingChange?: (hostname: string, applying: boolean) => void;
}

const DnsConfiguration: React.FC<DnsConfigurationProps> = ({
  domain,
  records,
  mode,
  showHeader = true,
  domainId,
  serverId,
  connectionRevision = 0,
  onConnected,
  onApplyingChange,
}) => {
  const { t } = useI18n();
  const d = t.deploy.dns;

  const displayRecords = records ?? [];
  if (!displayRecords.length && !domainId) return null;

  const manual = displayRecords.length > 0 && (
    <>
      {displayRecords.map((record, i) => (
        <DnsRecordCard key={`${record.type}-${record.host}-${i}`} record={record} />
      ))}

      {mode === "selfhosted" && (
        <p className="px-0.5 text-xs leading-relaxed text-muted-foreground">
          {domain.startsWith("*.") ? t.projectSettings.domains.wildcard.notice : (
            <>
              {d.selfInfoPre}
              <span className="font-medium text-foreground">{d.recordA}</span>
              {d.selfInfoMid}
            </>
          )}
        </p>
      )}
    </>
  );

  return (
    <div className="space-y-3">
      {showHeader && <h3 className="break-all text-sm font-medium text-foreground">{domain}</h3>}
      <DnsSetup
        plan={
          domainId
            ? () => domainsApi.dnsPlan(domainId, serverId).then((r) => r.data)
            : () =>
                dnsApi.verifyZone(domain).then((result) => ({
                  status: result.status,
                  provider: result.provider,
                  zoneName: result.zoneName,
                  reason: result.message,
                  records: [],
                }))
        }
        apply={
          domainId ? () => domainsApi.dnsApply(domainId, serverId).then((r) => r.data) : undefined
        }
        reloadKey={`${domainId ?? domain}:${serverId ?? "project"}`}
        refreshKey={connectionRevision}
        hostname={domain}
        onConnected={onConnected}
        onApplyingChange={onApplyingChange}
      >
        {manual}
      </DnsSetup>
    </div>
  );
};

export default DnsConfiguration;
