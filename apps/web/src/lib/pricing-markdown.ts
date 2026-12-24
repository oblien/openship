import { managementIncludedServers } from "@repo/core";
import type { Copy } from "@/i18n/copy";
import { faq } from "@/app/(site)/[locale]/(marketing)/pricing/_data";
import { CLOUD_SLA, cloudSlaUptimePercent } from "./cloud-service";
import { cloudPlanCapacity, mailFrom, money, type CloudPricing } from "./pricing";
import { SITE_URL } from "./sitemap-builder";

/** Plain-text pricing for /pricing.md. Prices come only from the live Cloud catalog;
 * when it is unavailable the file names no price and points to the pricing page. */
export function pricingMarkdown(pricing: CloudPricing, copy: Copy): string {
  const sections = [
    `# OpenShip pricing\n\nURL: ${SITE_URL}/pricing`,
    "OpenShip (openship.io) is the open-source deployment platform under Apache 2.0. It is not related to Openship (openship.org), an e-commerce order-routing app.",
    "## Self-hosted\n\nFree. Run the full platform on your own servers under Apache 2.0, with no OpenShip subscription or per-seat fees. You pay your infrastructure provider directly.",
  ];

  if (pricing.available) {
    const rows = pricing.tiers.map((plan) => {
      const annual =
        pricing.annual.enabled && plan.price.annual ? `${money(plan.price.annual)}/year` : "-";
      const { vcpu, ram, disk, projects } = cloudPlanCapacity(plan);
      return `| ${plan.name} | ${money(plan.price.monthly)}/month | ${annual} | ${vcpu} | ${ram} | ${disk} | ${projects} | ${cloudSlaUptimePercent(plan.id)}% |`;
    });
    sections.push(
      [
        "## OpenShip Cloud",
        "",
        "Each paid Cloud Space includes one managed server. Its projects and builds share the listed capacity. Your monthly or yearly Compute plan renews at the price you signed up for.",
        "",
        "| Plan | Monthly | Yearly | vCPU | RAM | Storage | Projects | Monthly uptime SLA |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ...rows,
        "",
        `[Cloud SLA](${SITE_URL}${CLOUD_SLA.termsHref}) · [Billing and plan changes](${SITE_URL}/docs/guides/billing)`,
        "",
        pricing.freeTier
          ? `${pricing.freeTier.name} plan: $0, no payment card. Upload a built folder and get one static site at an HTTPS .opsh.io address, up to 25 MB and 1,000 files. It runs no builds or servers. [How to publish](${SITE_URL}/docs/guides/free-static-hosting.md)`
          : null,
        pricing.customTiers.length > 0
          ? "Enterprise limits and pricing are agreed with sales."
          : null,
      ]
        .filter((line): line is string => line !== null)
        .join("\n"),
    );
  } else {
    sections.push(`## OpenShip Cloud\n\nCurrent Cloud prices are listed at ${SITE_URL}/pricing.`);
  }

  if (pricing.management) {
    const management = pricing.management;
    sections.push(
      [
        "## Server management (your own servers, managed from OpenShip Cloud)",
        "",
        `- Manage Basic starts at ${money(management.monthlyCents)}/month per workspace, including ${management.includedServers} servers.`,
        management.priorityMonthlyCents != null
          ? `- Manage Priority costs ${money(management.priorityMonthlyCents)}/month per workspace, including ${managementIncludedServers(management, "priority")} servers and priority support.`
          : null,
        management.annual
          ? `- Billed yearly per workspace: Basic ${money(management.annual.basicCents)}, Priority ${money(management.annual.priorityCents)}, each extra server ${money(management.annual.extraServerCents)}.`
          : null,
        "- Both plans support your own VPS and VMs in your AWS, Azure or Google Cloud account. You pay your provider directly.",
        `- ${money(management.extraServerMonthlyCents)}/month for each additional server.`,
        management.includedWithCloud
          ? `- Paid Cloud Spaces include basic management for ${management.includedServers} of your own servers.`
          : null,
      ]
        .filter((line): line is string => line !== null)
        .join("\n"),
    );
  }

  const sending = mailFrom(pricing.mail, "sending");
  const mailboxes = mailFrom(pricing.mail, "mailboxes");
  if (sending && mailboxes) {
    sections.push(
      `## OpenShip Mail\n\n- Sending API from ${sending}/month.\n- Shared mailboxes from ${mailboxes}/month.`,
    );
  }

  sections.push(
    "## Common questions\n\n" +
      faq(pricing, copy)
        .map(({ q, a, link }) =>
          [`### ${q}\n\n${a}`, link && `[${link.label}](${SITE_URL}${link.href})`].filter(Boolean).join(" "),
        )
        .join("\n\n"),
  );

  return `${sections.join("\n\n")}\n`;
}
