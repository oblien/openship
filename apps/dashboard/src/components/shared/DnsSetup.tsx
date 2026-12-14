"use client";

import { useId, useState, type ReactNode } from "react";
import { useI18n } from "@/components/i18n-provider";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Tabs } from "@/components/ui/Tabs";
import { AutoDnsPanel, type AutoDnsPanelProps } from "./AutoDnsPanel";

type Props = AutoDnsPanelProps & {
  layout?: "provider-first" | "manual-first" | "methods";
  children?: ReactNode;
  providerPicker?: ReactNode;
};

/** Record values come from the feature. Provider connection, preview and writes use one flow. */
export function DnsSetup({ layout = "provider-first", children, providerPicker, ...provider }: Props) {
  const { t } = useI18n();
  const id = useId();
  const [requested, setRequested] = useState(false);
  const [method, setMethod] = useState<"manual" | "provider">("manual");
  const panel = <AutoDnsPanel {...provider} />;
  if (layout === "methods") {
    return (
      <div className="min-w-0 space-y-4">
        <Tabs
          idPrefix={id}
          ariaLabel={t.deploy.dns.title}
          size="sm"
          variant="pills"
          value={method}
          tabs={[
            { key: "manual", label: t.autoDns.manualSetup },
            { key: "provider", label: t.autoDns.connection.provider },
          ]}
          onChange={(key) => {
            setMethod(key);
            if (key === "provider") setRequested(true);
          }}
        />
        <div
          role="tabpanel"
          id={id + "-panel-manual"}
          aria-labelledby={id + "-tab-manual"}
          hidden={method !== "manual"}
        >
          {children}
        </div>
        <div
          role="tabpanel"
          id={id + "-panel-provider"}
          aria-labelledby={id + "-tab-provider"}
          hidden={method !== "provider"}
        >
          {providerPicker}
          {requested && panel}
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {layout === "manual-first" ? (
        <>
          {children}
          <details
            className="text-sm"
            onToggle={(event) => {
              if (event.currentTarget.open) setRequested(true);
            }}
          >
            <DisclosureSummary className="cursor-pointer py-2 font-medium">
              {t.autoDns.providerSetup}
            </DisclosureSummary>
            {requested && panel}
          </details>
        </>
      ) : (
        <>
          {panel}
          {children && (
            <details className="rounded-xl bg-muted/30" open={!provider.apply}>
              <DisclosureSummary className="cursor-pointer rounded-xl px-4 py-3 text-sm font-medium text-foreground focus-visible:outline-primary">
                {t.autoDns.manualSetup}
              </DisclosureSummary>
              <div className="space-y-2.5 p-4">{children}</div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
