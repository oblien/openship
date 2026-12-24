import type { Copy } from "@/i18n/copy";
import { cloudFrom, money, type CloudPricing } from "@/lib/pricing";
import { cloudPlanHref } from "@/lib/cloud-links";
import { cloudSlaPlanSummary } from "@/lib/cloud-service";
import { FREE_STATIC_HOSTING } from "@/lib/product";

export interface FaqItem {
  q: string;
  a: string;
  link?: { href: string; label: string };
}

export function pricingFaqs(pricing: CloudPricing, copy: Copy) {
  const startingPrice = cloudFrom(pricing);
  const annual = pricing.management?.annual;

  const privacy = { href: "/privacy#support-access", label: copy("Read our privacy policy") };
  const compute: FaqItem[] = [
    {
      q: copy("Will my Compute price go up after the first month or year?"),
      a: copy(
        "No. As long as you keep the same plan, your regular price stays the same, even if new customers pay more. If you use a temporary discount, you’ll pay that regular price when it ends.",
      ),
    },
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
        pricing.freeTier ? copy("Hosting one static site is free.") : null,
        startingPrice
          ? copy("Cloud plans start at {value0}/month.", { value0: startingPrice })
          : copy("See your dashboard for current Cloud plans and availability."),
        copy("You pay per Cloud Space. Adding teammates costs nothing extra. Manage is a separate plan for servers you provide."),
        pricing.customTiers.length > 0
          ? copy("Enterprise limits and pricing are agreed with sales.")
          : null,
      ]
        .filter((text): text is string => text !== null)
        .join(" "),
    },
    ...(pricing.freeTier
      ? [
          {
            q: copy(FREE_STATIC_HOSTING.question),
            a: copy(FREE_STATIC_HOSTING.answer),
            link: { href: "/docs/guides/free-static-hosting", label: copy("Publish a static site for free") },
          },
        ]
      : []),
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
        "In Billing, you can upgrade at a prorated price or schedule a smaller plan for renewal. Cancel renewal to keep access until your paid period ends. Storage charges continue for any disks you keep.",
      ),
    },
  ];

  const manage: FaqItem[] = [
    {
      q: copy("Can I use a VPS from my own provider?"),
      a: copy(
        "Yes. Add your Linux server in Servers → Add Server with its public IP and an SSH key or password. You can keep your existing VPS and use Manage without buying Compute.",
      ),
      link: { href: "/docs/guides/custom-servers", label: copy("Connect your VPS") },
    },
    {
      q: copy("Does my app’s traffic go through OpenShip Cloud?"),
      a: copy(
        "When your domain points to your VPS, requests go straight to that server. It handles HTTPS and routes requests to your app. OpenShip Cloud connects separately over SSH to deploy and monitor your app.",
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
      q: copy("How much does server management cost?"),
      a: pricing.management
        ? copy(
            "Manage Basic costs {basic} per workspace each month and covers {count} servers. Each additional server costs {extra} per month.",
            {
              basic: money(pricing.management.monthlyCents),
              count: pricing.management.includedServers,
              extra: money(pricing.management.extraServerMonthlyCents),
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
        : copy("Management pricing is temporarily unavailable."),
    },
    {
      q: copy("Can I connect my cloud accounts to Manage?"),
      a: copy(
        "Yes. Connect AWS, Azure or Google Cloud in Settings → Integrations. Each VM you add or create uses one server slot. Connecting an account or deploying a Cloudflare Worker uses none. You pay your provider for usage.",
      ),
      link: { href: "/docs/guides/cloud-account-destinations", label: copy("Connect a cloud account") },
    },
    {
      q: copy("What happens if I cancel Manage?"),
      a: copy(
        "When your paid period ends, OpenShip stops deploying and monitoring your apps. Your apps and databases keep running, and your files stay on your servers.",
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
      a: [
        copy("Yes. Newsletters and emails sent through the API share your monthly sending allowance."),
        copy("Each recipient uses 1 send plus 10 extra sends per MB of attachments, rounded up."),
      ].join(" "),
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
        "Yes. OpenShip can move Docker images and data between your servers and OpenShip Cloud. Schedule a maintenance window because the source containers stop while OpenShip copies the data.",
      ),
      link: { href: "/docs/guides/server-to-server-migration", label: copy("Open migration guide") },
    },
  ];

  return { compute, manage, mail, general };
}

export function faq(pricing: CloudPricing, copy: Copy): FaqItem[] {
  return Object.values(pricingFaqs(pricing, copy)).flat();
}

export const CLOUD_CTA_HREF = cloudPlanHref();
