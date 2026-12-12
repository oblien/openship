import {
  AppError,
  providerBillingPeriod,
  billingProviderForCredential,
  cloudAccountBillingAccess,
} from "@repo/core";
import { repos } from "@repo/db";
import type { ProviderBillingOperations, ProviderBillingReport } from "@repo/contracts";
import type { ScopedServices } from "../../../resource-operations";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { cloudAccount } from "../credentials/cloud-account";
import { decodeCredentialSecrets } from "../credentials/credential.service";
import { digitalOceanBilling } from "./digitalocean-billing";

// Billing is an account capability. A DNS or backup connection does not need
// to be authorized for virtual machines or Workers to read its own invoices.
async function billingSource(organizationId: string, id: string) {
  const record = await repos.credential.findById(organizationId, id);
  if (!record || record.status !== "active")
    throw new AppError("Select an active billing connection in this workspace.", 409);
  const provider = billingProviderForCredential(record.provider);
  if (
    !provider ||
    provider === "gcp" ||
    provider === "oblien" ||
    ["off", "portal"].includes(cloudAccountBillingAccess(provider, record.publicFields))
  )
    throw new AppError("Enable provider billing for this connection in Integrations first.", 409);
  const secrets = decodeCredentialSecrets(record);
  if (!secrets) throw new AppError("Reconnect this account to read provider billing.", 409);
  const billing =
    provider === "digitalocean"
      ? await digitalOceanBilling(secrets.apiToken)
      : cloudAccount(provider, organizationId, record.publicFields, secrets).billing?.();
  if (!billing) throw new AppError("This connection does not support billing imports.", 409);
  return { record, provider, billing };
}

type ReportRow = Awaited<ReturnType<typeof repos.providerBilling.list>>[number];
function present(row: ReportRow): ProviderBillingReport {
  return {
    provider: row.provider,
    scope: row.scope,
    month: row.month,
    accountName: row.accountName,
    importedAt: row.importedAt.toISOString(),
    ...row.data,
  };
}

export const providerReports: ScopedServices<typeof ProviderBillingOperations> = {
  async listProviderBilling(ctx, { month, scopes: requestedScopes }) {
    const rows = await repos.providerBilling.list(ctx.organizationId, month);
    // Account views need the individual Azure resource groups. Keep subscription
    // de-duplication for consumers that aggregate spending across accounts.
    if (requestedScopes === "all") return rows.map(present);
    const scopes = new Set(rows.filter((row) => row.provider === "azure").map((row) => row.scope));
    return rows
      .filter((row) => {
        const split = row.scope.indexOf("/resourcegroups/");
        return row.provider !== "azure" || split < 0 || !scopes.has(row.scope.slice(0, split));
      })
      .map(present);
  },
  async importProviderBilling(ctx, { credentialId, month }) {
    await requireOrganizationAdmin(ctx);
    const period = providerBillingPeriod(month);
    if (!period)
      throw new AppError("Choose the current month or one of the previous twelve months.", 400);
    const { record, provider, billing } = await billingSource(ctx.organizationId, credentialId);
    const importedAt = new Date();
    let data;
    try {
      data = await billing.read(period);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        "The provider could not return billing data. Check billing read access and try again.",
        502,
      );
    }
    const saved = await repos.providerBilling.save(ctx.userId, record, {
      organizationId: ctx.organizationId,
      provider,
      scope: billing.scope,
      month,
      accountName: record.name,
      data: { ...data, credentialId },
      importedAt,
    });
    audit.recordAsync(operationAuditContext(ctx), {
      eventType: "billing:admin",
      resourceType: "billing",
      resourceId: ctx.organizationId,
      after: { operation: "importProviderBilling", credentialId, month },
    });
    return present(saved);
  },
};
