"use client";

import { useSearchParams } from "next/navigation";
import { ManagementBilling } from "@/components/billing/ManagementPlan";
import { CloudBillingLink } from "@/components/billing/CloudBillingLink";
import { BillingStatusPage } from "../_components/BillingHeader";
import BillingTabSkeleton from "../_components/BillingTabSkeleton";
import { useSession } from "@/lib/auth-client";
import { ManagementPlanLayout } from "@/components/billing/ManagementPlanLayout";

export default function ManagePage() {
  const query = useSearchParams();
  const requested = query?.get("plan");
  const organizationId = query?.get("organizationId");
  const { data: session, isPending } = useSession();
  if (organizationId && isPending)
    return (
      <BillingStatusPage>
        <BillingTabSkeleton />
      </BillingStatusPage>
    );
  if (organizationId && session?.session.activeOrganizationId !== organizationId) {
    return <CloudBillingLink organizationId={organizationId} tab="manage"
      returnQuery={Object.fromEntries(query?.entries() ?? [])} />;
  }
  return (
    <ManagementPlanLayout><ManagementBilling
      detailView
      initialPlan={requested === "basic" || requested === "priority" ? requested : undefined}
    /></ManagementPlanLayout>
  );
}
