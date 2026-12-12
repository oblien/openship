"use client";

import { useId, useState } from "react";
import type { AwsComposeOptions } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { AwsComposeServiceIcon, awsComposeServiceInfo, AwsComposeSummary } from "./AwsComposeSummary";
import { awsComposeDestination } from "../deploy-target-label";

interface Props {
  plan: AwsComposeOptions;
  region?: string;
  publishedUrl?: string | null;
}

/** Keep one row beside the logs regardless of the number of services. */
export function AwsComposeResourceButton({ plan, region, publishedUrl }: Props) {
  const { t } = useI18n();
  const { counts, deploymentProcessing: copy } = t.importProject;
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const { dialog, onKeyDown } = useDialogFocus(close, open);
  const title = useId();
  const services = Object.values(plan.services);
  const count = interpolate(services.length === 1 ? counts.serviceOne : counts.serviceOther, {
    count: String(services.length),
  });
  // Several tasks can use the same product. Count services, but show each mark once.
  const products = new Map(services.map(service => [awsComposeServiceInfo(service).icon, service]));

  return (
    <div className="mt-4 border-t border-border/50 pt-3">
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl bg-muted px-3 py-2.5 text-sm font-medium transition-colors hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="inline-flex items-center gap-2">
          <span aria-hidden="true" className="inline-flex -space-x-1.5 rtl:space-x-reverse">
            {[...products].slice(0, 3).map(([icon, service]) => (
              <span key={icon ?? "existing"} className="inline-flex size-6 items-center justify-center rounded-md bg-muted ring-2 ring-muted">
                <AwsComposeServiceIcon service={service} />
              </span>
            ))}
          </span>
          {count}
        </span>
        <span className="ms-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
          {copy.viewResources}
          <Icon name="chevron-right" aria-hidden="true" className="size-3.5 rtl:rotate-180" />
        </span>
      </button>
      {open && (
        <Modal isOpen onClose={close} width="100%" maxWidth="46rem" maxHeight="85dvh" overflow="hidden" showCloseButton={false}>
          <div ref={dialog} tabIndex={-1} onKeyDown={onKeyDown} role="dialog" aria-modal="true" aria-labelledby={title}
            className="flex min-h-0 flex-col outline-none">
            <header className="flex shrink-0 items-center gap-3 border-b border-border/50 px-5 py-4">
              <InfrastructureProviderLogo providerId="aws" className="size-9 rounded-xl" />
              <div className="min-w-0 flex-1">
                <h2 id={title} className="text-base font-semibold">{copy.awsResources}</h2>
                <p className="text-xs text-muted-foreground">
                  {awsComposeDestination}{region && <> · <bdi>{region}</bdi></>}
                </p>
              </div>
              <button type="button" onClick={close} aria-label={t.settings.common.close}
                className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <Icon name="close" aria-hidden="true" className="size-5" />
              </button>
            </header>
            <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-2" tabIndex={0}>
              <div className="flex items-center justify-between gap-3 pt-4 text-sm">
                <span className="inline-flex items-center gap-2 font-medium">
                  <Icon name="docker" aria-hidden="true" className="size-4" /> Docker Compose
                </span>
                <span className="text-xs text-muted-foreground">{count}</span>
              </div>
              <AwsComposeSummary plan={plan} publishedUrl={publishedUrl} />
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
