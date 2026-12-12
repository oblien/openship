"use client";

import { useRouter } from "next/navigation";
import { useI18n } from "@/components/i18n-provider";
import { Tabs } from "@/components/ui/Tabs";

export function BillingSections({ view }: { view: "plans" | "providers" }) {
  const { t } = useI18n();
  const copy = t.billing.providerReports;
  const router = useRouter();
  return (
    <Tabs
      ariaLabel={t.billing.home.plansAndBilling}
      tabs={[
        { key: "plans", label: copy.plans, href: "/billing", icon: "credit-card" },
        { key: "providers", label: copy.accounts, href: "/billing/providers", icon: "cloud" },
      ]}
      value={view}
      onChange={(key) => router.push(key === "plans" ? "/billing" : "/billing/providers")}
    />
  );
}
