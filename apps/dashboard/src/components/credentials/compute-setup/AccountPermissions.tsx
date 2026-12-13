import type { ReactNode } from "react";
import {
  computeProviderForCredential,
  cloudflareDnsEnabled,
  digitalOceanDnsEnabled,
  type ComputeProvider,
  type CredentialField,
  type CredentialProvider,
} from "@repo/core";
import type { IconName } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { providerCopy } from "../IntegrationCatalog";
import type { Credential } from "@/lib/api/credentials";
import { cn } from "@/lib/utils";
import { computeServiceIcon, permissionFieldIcon } from "@/components/providers/provider-services";
import { ProviderIconTile } from "@/components/providers/ProviderIconTile";

function PermissionRow({ icon, label, value }: { icon: IconName; label: string; value: string }) {
  return (
    <div className="grid grid-cols-[2rem_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 py-2.5 @min-[25rem]/grants:grid-cols-[2rem_minmax(0,1fr)_minmax(0,45%)]">
      <dt className="col-span-2 grid grid-cols-subgrid items-center text-sm font-medium">
        <ProviderIconTile icon={icon} />
        <span>{label}</span>
      </dt>
      <dd className="col-start-2 text-xs text-muted-foreground @min-[25rem]/grants:col-start-3 @min-[25rem]/grants:text-end">
        {value}
      </dd>
    </div>
  );
}

export function SavedAccountPermissions({
  descriptor,
  account,
  open,
}: {
  descriptor: CredentialProvider;
  account: Credential;
  open?: boolean;
}) {
  const { t } = useI18n();
  const values = account.publicFields ?? {};
  if (descriptor.id === "cloudflare" && values.authorization === "oauth" && values.workerAccess) {
    const copy = t.deploy.workerPlan;
    return (
      <dl className="@container/grants">
        <PermissionRow
          icon="cloud"
          label={copy.inventory}
          value={
            !values.accountId
              ? copy.chooseAccount
              : values.workerAccess === "deploy"
                ? copy.deployAccess
                : copy.browse
          }
        />
      </dl>
    );
  }
  const provider = computeProviderForCredential(descriptor.id, values);
  const fields = descriptor.fields.filter((field) => field.permission && field.type === "select");
  const copy = providerCopy(t.settings.credentials, descriptor.id);
  const administratorField = fields.find(field => field.key === "administratorAccess");
  const administratorLabel = provider === "aws"
    ? t.servers.compute.setup.awsAdministrator
    : copy?.fields?.administratorAccess?.label ?? administratorField?.label;
  const grants = fields.length > 0 && (
    <dl className="@container/grants divide-y divide-border/50">
      {fields.map((field) => {
        const administrator = field.key === "administratorAccess";
        // Older connections didn't record their role selection. Optional workspace
        // services, on the other hand, use the catalog's opt-in default.
        const value = descriptor.id === "cloudflare" && field.key === "manageDns"
          ? (cloudflareDnsEnabled(values) ? "on" : "off")
          : descriptor.id === "digitalocean" && field.key === "manageDns"
          ? (digitalOceanDnsEnabled(values) ? "on" : "off")
          : values[field.key] || (administrator ? undefined : field.options?.[0]?.value);
        const option = field.options?.find((item) => item.value === value);
        let label = option?.label ?? t.settings.audit.sources.unknown;
        if (administrator && option) {
          label =
            value === "on" ? t.servers.managedControls.enabled : t.servers.managedControls.disabled;
        }
        return (
          <PermissionRow
            key={field.key}
            icon={permissionFieldIcon(field.key)}
            label={
              administrator && administratorLabel
                ? administratorLabel
                : (copy?.fields?.[field.key]?.label ?? field.label)
            }
            value={label}
          />
        );
      })}
    </dl>
  );
  return (
    <AccountPermissions
      provider={provider}
      administratorLabel={administratorLabel}
      permissions={fields.filter((field) => field.key !== "administratorAccess")}
      values={values}
      open={open}
      readOnly
    >
      {!provider && !grants && (
        <p className="py-3 text-muted-foreground">{copy?.summary ?? descriptor.summary}</p>
      )}
      {grants}
    </AccountPermissions>
  );
}

export function AccountPermissions({
  provider,
  permissions,
  values,
  administratorControl,
  administratorLabel,
  readOnly = false,
  open,
  children,
}: {
  provider?: ComputeProvider;
  permissions: readonly CredentialField[];
  values: Readonly<Record<string, string>>;
  administratorControl?: ReactNode;
  administratorLabel?: string;
  readOnly?: boolean;
  open?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const copy = t.servers.compute;
  const administrator = values.administratorAccess === "on";
  const allSelected =
    permissions.length > 0 &&
    permissions.every(
      (field) => field.fullAccessValue && values[field.key] === field.fullAccessValue,
    );
  const selected = permissions.flatMap((field) => {
    const value = values[field.key];
    if (!value || value === "off") return [];
    const option = field.options?.find((option) => option.value === value);
    if (!option) return [];
    return [field.options?.length === 2 ? field.label : option.label];
  });
  const serviceLabel = allSelected
    ? copy.setup.allServices
    : [provider && copy.services[provider], ...selected].filter(Boolean).join(" · ");
  const valueLabel =
    administrator && administratorLabel && !administratorControl ? administratorLabel : serviceLabel;
  return (
    <div className="w-full divide-y divide-border/50 rounded-xl bg-muted/40 text-sm">
      {administratorControl && (
        <div className={cn("rounded-t-xl px-4 py-3", administrator && "bg-warning/10 text-warning")}>
          {administratorControl}
        </div>
      )}
      <details
        open={open || undefined}
        className={
          readOnly && valueLabel
            ? "[&[open]>summary>span:last-child]:hidden [&[open]>summary>.disclosure-chevron]:ms-auto"
            : undefined
        }
      >
        <DisclosureSummary
          valueLabel={valueLabel}
          className={cn(
            "gap-3 rounded-xl px-4 py-3 font-medium hover:bg-muted/60",
            !valueLabel && "[&>.disclosure-chevron]:order-last [&>.disclosure-chevron]:ms-auto",
          )}
        >
          {administratorControl ? copy.setup.workspaceServices : copy.setup.accountPermissions}
        </DisclosureSummary>
        <div className="border-t border-border/50 px-4">
          {provider && (
            <dl className="@container/grants">
              <PermissionRow
                icon={computeServiceIcon(provider)}
                label={copy.services[provider]}
                value={copy.setup.included}
              />
            </dl>
          )}
          <div
            className={cn(provider && "border-t border-border/50", !readOnly && "space-y-3 py-3")}
          >
            {children}
          </div>
        </div>
      </details>
    </div>
  );
}
