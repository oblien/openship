import {
  BillingTotals,
  addBillingDecimals,
  AppError,
  type ProviderBillingData,
  type providerBillingPeriod,
} from "@repo/core";
import { digitaloceanBillingRequest, DigitalOceanApiError } from "../../../lib/digitalocean-api";

interface Page {
  links?: { pages?: { next?: string } };
}
interface Invoice {
  invoice_id: string;
  invoice_uuid: string;
  invoice_period: string;
  amount: string;
}
interface Line {
  product?: string;
  amount: string;
  duration?: string;
  duration_unit?: string;
}
const path = "/customers/my/invoices";
const uuid = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const denied = (error: unknown) =>
  error instanceof DigitalOceanApiError && [401, 403].includes(error.providerStatus);
const usd = (amount: string) => ({ amount, currency: "USD" });

// Never follow links supplied by the account. The list and invoice items
// paginate independently. A truncated list is not an account total.
async function pages(
  token: string,
  route: string,
  read: (page: Page & Record<string, unknown>) => void,
) {
  for (let page = 1; page <= 50; page++) {
    const result = await digitaloceanBillingRequest<Page & Record<string, unknown>>(
      token,
      route + "?per_page=200&page=" + page,
    );
    read(result);
    if (!result.links?.pages?.next) return;
  }
  throw new AppError("DigitalOcean returned too many billing results.", 502);
}

export async function digitalOceanBilling(token: string) {
  const identity = await digitaloceanBillingRequest<{ account?: { team?: { uuid?: string } } }>(
    token,
    "/account",
  ).catch((error) => {
    if (denied(error))
      throw new AppError(
        "Grant account:read and billing:read to this DigitalOcean team token.",
        403,
      );
    throw error;
  });
  // A user can belong to multiple teams. Never use the user's ID as the payer.
  const team = identity.account?.team?.uuid;
  if (!team || !(uuid.test(team) || /^[a-f0-9]{40}$/i.test(team)))
    throw new AppError("DigitalOcean could not identify the billing team.", 502);
  return {
    scope: "do:team:" + team,
    async verify() {
      await digitaloceanBillingRequest(token, path + "?per_page=1");
    },
    async read(
      period: NonNullable<ReturnType<typeof providerBillingPeriod>>,
    ): Promise<ProviderBillingData> {
      const month = period.start.slice(0, 7);
      const invoices = new Map<string, Invoice>();
      let preview: Invoice | undefined;
      try {
        await pages(token, path, (page) => {
          if (!Array.isArray(page.invoices))
            throw new AppError("Incomplete DigitalOcean invoice list.", 502);
          const current = page.invoice_preview as Invoice | undefined;
          if (period.current && current?.invoice_period === month) preview = current;
          for (const item of page.invoices as Invoice[]) {
            if (item.invoice_period !== month) continue;
            if (!item.invoice_id || !uuid.test(item.invoice_uuid))
              throw new AppError("Incomplete DigitalOcean invoice.", 502);
            invoices.set(item.invoice_uuid, item);
          }
        });
      } catch (error) {
        if (!denied(error)) throw error;
        return {
          charges: [],
          invoices: [],
          provisional: period.current,
          costAccess: "permission",
          invoiceAccess: "permission",
          usageAccess: "permission",
        };
      }

      const final = Array.from(invoices.values());
      const documents = final.length ? final : preview ? [preview] : [];
      const report: ProviderBillingData = {
        charges: documents.length
          ? [usd(documents.reduce((sum, item) => addBillingDecimals(sum, item.amount), "0"))]
          : [],
        invoices: final.map((item) => ({ id: item.invoice_id, total: usd(item.amount) })),
        provisional: period.current,
        costAccess: "available",
        invoiceAccess: "available",
      };
      const services = new Map<string, string>();
      const meters = new BillingTotals();
      try {
        if (documents.length > 20) throw new AppError("Too many invoice breakdowns.", 502);
        for (const document of documents) {
          const id = document === preview ? "preview" : document.invoice_uuid;
          await pages(token, path + "/" + id, (page) => {
            if (!Array.isArray(page.invoice_items))
              throw new AppError("Incomplete invoice items.", 502);
            for (const item of page.invoice_items as Line[]) {
              const name = item.product?.trim();
              if (!name) continue;
              services.set(name, addBillingDecimals(services.get(name) ?? "0", item.amount));
              const unit = item.duration_unit?.trim();
              if (!unit || item.duration == null || item.duration === "") continue;
              meters.add(name, unit, item.duration);
            }
          });
        }
        report.usage = meters.values();
        report.services = [...services].map(([name, amount]) => ({ name, amount: usd(amount) }));
        report.usageAccess = "available";
      } catch (error) {
        // diagnostics-ignore: Keep accessible invoices when usage permission is missing.
        report.usageAccess = denied(error) ? "permission" : "unavailable";
      }
      return report;
    },
  };
}
