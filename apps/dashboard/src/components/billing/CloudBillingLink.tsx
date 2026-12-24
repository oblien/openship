"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { setActiveOrganizationId } from "@/lib/api/client";
import { useI18n } from "@/components/i18n-provider";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { UnavailablePanel } from "@/app/(dashboard)/billing/_components/BillingUnavailable";
import { BillingStatusPage } from "@/app/(dashboard)/billing/_components/BillingHeader";
import BillingTabSkeleton from "@/app/(dashboard)/billing/_components/BillingTabSkeleton";
import { changeMailPlanHref, emailPlansHref, parseMailProduct } from "@repo/core/managed-mail";
import type { BillingTab } from "@/app/(dashboard)/billing/_components/billing-tabs";
import { newServerBillingHref, scopedBillingHref, planResourceHref, type PlanResource, type PlanDetailTab } from "@/lib/billing-links";

type LinkFailure = "denied" | "signIn" | "temporary";

function linkFailure(status?: number): LinkFailure {
  if (status === 401) return "signIn";
  if (status === 0 || status === 408 || status === 429 || (status && status >= 500))
    return "temporary";
  return "denied";
}

/** A billing email must never silently open checkout for a different active org. */
export function CloudBillingLink({
  organizationId,
  tab,
  workspaceId,
  embedded = false,
  newServer = false,
  purchase,
  returnQuery,
  resource,
  planTab,
}: {
  organizationId: string;
  tab: BillingTab | "manage" | "home";
  workspaceId?: string;
  embedded?: boolean;
  newServer?: boolean;
  purchase?: Parameters<typeof newServerBillingHref>[1];
  returnQuery?: Record<string, string | string[] | undefined>;
  resource?: PlanResource;
  planTab?: PlanDetailTab;
}) {
  const { t } = useI18n();
  const [failure, setFailure] = useState<LinkFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    if (
      !organizationId ||
      organizationId.length > 255 ||
      (workspaceId?.length ?? 0) > 255 ||
      ((resource && ("pool" in resource ? resource.pool : resource.serviceId))?.length ?? 0) > 255
    ) {
      setFailure("denied");
      return;
    }
    setFailure(null);
    void authClient.organization
      .setActive({ organizationId })
      .then((result) => {
        if (disposed) return;
        if (result.error) {
          setFailure(linkFailure(result.error.status));
          return;
        }
        setActiveOrganizationId(organizationId);
        // Keep receipt reconciliation across an authorized organization switch,
        // without carrying flags that could start another purchase.
        const query = new URLSearchParams();
        for (const key of [
          "checkout",
          "topup",
          "session_id",
          "tier",
          "interval",
          "offer",
          "plan",
        ]) {
          const value = returnQuery?.[key];
          if (typeof value === "string") query.set(key, value);
        }
        const path = tab === "home" ? "/billing" : `/billing/${tab}`;
        if (tab === "manage" && (returnQuery?.tab === "overview" || returnQuery?.tab === "payment"))
          query.set("tab", returnQuery.tab);
        if (resource) {
          query.set("organizationId", organizationId);
          if (returnQuery?.changePlan === "1") query.set("changePlan", "1");
          window.location.assign(planResourceHref(resource, planTab, query));
        } else
          window.location.assign(
            newServer && returnQuery?.product === "email"
              ? typeof returnQuery.changeMail === "string" ? changeMailPlanHref(returnQuery.changeMail, organizationId) : emailPlansHref(typeof returnQuery.mailPlan === "string" ? returnQuery.mailPlan : null, organizationId, parseMailProduct(returnQuery.mailProduct), Number(returnQuery.storageGB) || undefined)
              : newServer
              ? newServerBillingHref(organizationId, purchase)
              : scopedBillingHref(`${path}?${query}`, { workspaceId, organizationId }),
          );
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/components/billing/CloudBillingLink");
        if (!disposed) setFailure("temporary");
      });
    return () => {
      disposed = true;
    };
  }, [organizationId, tab, workspaceId, newServer, purchase, returnQuery, resource, planTab, attempt]);
  const { unavailable, creditAlert } = t.billing;
  const copy = failure === "temporary"
    ? unavailable.loadFailed
    : failure === "signIn"
      ? unavailable.signInRequired
      : { title: unavailable.forbidden.title, description: creditAlert.wrongOrganization };
  const content = failure ? (
    <div role="alert">
      <UnavailablePanel title={copy.title} description={copy.description}>
        {failure === "temporary" && (
          <Button onClick={() => setAttempt((value) => value + 1)}>
            {unavailable.unreachable.tryAgain}
          </Button>
        )}
        {failure === "signIn" && (
          <Button asChild>
            <Link href="/login">{unavailable.signInRequired.signIn}</Link>
          </Button>
        )}
        <Button asChild variant="secondary">
          <Link href="/billing">{creditAlert.backToBilling}</Link>
        </Button>
      </UnavailablePanel>
    </div>
  ) : (
    <BillingTabSkeleton />
  );

  return embedded ? content : <BillingStatusPage>{content}</BillingStatusPage>;
}
