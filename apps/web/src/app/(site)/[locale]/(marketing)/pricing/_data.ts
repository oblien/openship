import type { Copy } from "@/i18n/copy";
import { UI, money, paidLadder, type CloudPricing } from "@/lib/pricing";
import { cloudPlanHref } from "@/lib/cloud-links";
import { cloudSlaPlanSummary } from "@/lib/cloud-service";

export interface FaqItem {
  q: string;
  a: string;
  link?: { href: string; label: string };
}

export function pricingFaqs(pricing: CloudPricing, copy: Copy) {
  const ladder = paidLadder(pricing);
  const annual = pricing.management?.annual;

  const privacy = { href: "/privacy#support-access", label: copy("Read our privacy policy") };
  const compute: FaqItem[] = [
    {
      q: copy("Do I get a dedicated virtual machine?"),
      a: copy(
        "Yes. Each new Compute plan comes with a VM dedicated to your Cloud Space. Your apps and builds share its memory, disk and vCPUs. Other customers can share the physical CPU cores.",
      ),
    },
    {
      q: copy("What can support see?"),
      a: copy(
        "When you ask for help or approve a review, support sees deployment details and error reports with sensitive values removed. We don’t browse your code, databases, files or secrets as part of support.",
      ),
      link: privacy,
    },
    {
      q: copy("How much does OpenShip Cloud cost?"),
      a: [
        ladder
          ? copy("Plans are {value0}, {value1}.", {
              value0: String(ladder),
              value1: String(UI.billedMonthly),
            })
          : copy("See your dashboard for current Cloud plans and availability."),
        pricing.annual.enabled
          ? copy("Choose Yearly to see the full annual price, paid once a year.")
          : null,
        copy(
          "Each subscription includes one Cloud Space for your projects, with no per-seat fees. Share the included CPU, RAM and storage across your projects and builds.",
        ),
        pricing.customTiers.length > 0
          ? copy("Enterprise limits and pricing are agreed with sales.")
          : null,
      ]
        .filter((text): text is string => text !== null)
        .join(" "),
    },
    {
      q: copy("Do I need to buy compute credits?"),
      a: copy(
        "No. New monthly and yearly Cloud plans cover CPU, RAM and storage for the entire paid period. Managed proxy traffic and backups are billed separately. Older metered plans keep the terms shown in Billing.",
      ),
    },
    {
      q: copy("Do all Cloud plans include an uptime SLA and support?"),
      a: [
        cloudSlaPlanSummary(copy),
        copy(
          "Every paid Cloud Space includes support and service credits under the Cloud SLA, with monthly or annual billing. The SLA covers OpenShip-managed infrastructure.",
        ),
      ].join(" "),
    },
    {
      q: copy("Can I change or cancel my plan?"),
      a: copy(
        "Cancel renewal from Billing and keep access until the end of your paid period. Upgrades use the provider’s prorated price and apply after payment. Resource reductions and billing-mode changes start at renewal. Review the amount due, effective date and any required restarts before confirming. Retained disks can incur storage charges after coverage ends until they are deleted.",
      ),
    },
  ];

  const manage: FaqItem[] = [
    {
      q: copy("Does my app’s traffic go through OpenShip Cloud?"),
      a: copy(
        "Point your domain directly at a VPS in São Paulo and visitors connect to that server. Manage doesn’t require traffic to leave Brazil. Internet providers and any CDN or proxy you enable determine the route.",
      ),
    },
    {
      q: copy("How are my SSH credentials protected?"),
      a: copy(
        "We encrypt saved SSH passwords, private keys and passphrases at rest. OpenShip decrypts them to connect to your server. Support staff don’t see these values during a review.",
      ),
      link: privacy,
    },
    {
      q: copy("Can I use a VPS from my own provider?"),
      a: copy(
        "Yes. Choose a Linux VPS that OpenShip can reach directly over SSH. You pay your provider for the server and OpenShip for management.",
      ),
    },
    {
      q: copy("How much does server management cost?"),
      a: pricing.management
        ? copy(
            "{value0}Standalone management starts at {value1} per workspace per month for {value2} servers. Additional servers cost {value3} each per month. You provide the compute and storage.",
            {
              value0: String(
                pricing.management.includedWithCloud
                  ? copy(
                      "Paid Cloud Spaces include basic management for {value0} of your own servers. ",
                      { value0: String(pricing.management.includedServers) },
                    )
                  : "",
              ),
              value1: String(money(pricing.management.monthlyCents)),
              value2: String(pricing.management.includedServers),
              value3: String(money(pricing.management.extraServerMonthlyCents)),
            },
          ) + (annual
            ? " " + copy(
                "Billed yearly, Basic costs {basic}, Priority costs {priority} and each extra server costs {extra}.",
                {
                  basic: money(annual.basicCents),
                  priority: money(annual.priorityCents),
                  extra: money(annual.extraServerCents),
                },
              )
            : "")
        : copy(
            "Choose Server management to see the current plans for managing your own infrastructure through OpenShip Cloud.",
          ),
    },
    {
      q: copy("What happens if I cancel Manage?"),
      a: copy(
        "Management remains available through your paid period. Your apps, databases and files keep running on your servers. Once the allowance ends, OpenShip Cloud stops managing those servers; it does not delete or stop them. You can manage them directly or subscribe again.",
      ),
    },
  ];

  const mail: FaqItem[] = [
    {
      q: copy("Can I buy email separately?"),
      a: copy(
        "Yes. Choose the Sending API for outgoing email or a mailbox plan to send and receive email on your domain.",
      ),
    },
    {
      q: copy("What’s the difference between shared and dedicated mailboxes?"),
      a: copy(
        "Shared mailboxes use a mail server with other customers. A dedicated plan runs your mailboxes on their own virtual machine. Both include webmail, IMAP and the Sending API.",
      ),
    },
    {
      q: copy("Do newsletters count toward my sending limit?"),
      a: copy(
        "Yes. Each subscriber you email counts toward your monthly allowance. A newsletter sent to 500 subscribers without attachments uses 500 sends.",
      ),
    },
  ];

  const general: FaqItem[] = [
    {
      q: copy("Is self-hosting really free?"),
      a: copy(
        "Yes. Run the full OpenShip platform on your own servers, free under Apache 2.0, with no OpenShip subscription or per-seat fees. You pay your infrastructure provider directly.",
      ),
    },
    {
      q: copy("Can I move between Cloud and my own servers?"),
      a: copy(
        "Yes. OpenShip uses standard containers and supports migration between Cloud and your own infrastructure. Your apps are portable, so you can choose where they run as your needs change.",
      ),
    },
  ];

  return { compute, manage, mail, general };
}

export function faq(pricing: CloudPricing, copy: Copy): FaqItem[] {
  return Object.values(pricingFaqs(pricing, copy)).flat();
}

export const CLOUD_CTA_HREF = cloudPlanHref();
