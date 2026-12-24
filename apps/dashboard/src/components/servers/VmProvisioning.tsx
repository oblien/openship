import Link from "next/link";
import { integrationAccountHref } from "@/lib/integration-navigation";
import { VM_CREATION_STEPS, type SetupStepProgress, type VmProvisionStep } from "@repo/core";
import type { ComputeDestinationSummary, ManagedMachine } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { SkeletonList } from "@/components/ui/Skeleton";
import { Button } from "@/components/ui/button";
import type { useScopedResource } from "@/hooks/use-scoped-resource";
import { Card } from "@/components/ui/card";
import { ServerProgressSteps } from "./ServerProgressSteps";

type ProvisionRow = ComputeDestinationSummary & { provisionStep: VmProvisionStep };

export function VmProvisioning({ row }: { row: ProvisionRow }) {
  const { t } = useI18n();
  const copy = t.servers.compute.provision;
  const { provisionStep } = row;
  const cleanupRequired = provisionStep === "cleanup_required";
  const rollback = provisionStep === "rolling_back" || cleanupRequired;
  const failed = row.state === "failed";
  // Active jobs poll every few seconds and normally checkpoint at least once a minute.
  const delayed = !!row.updatedAt && Date.now() - Date.parse(row.updatedAt) > 3 * 60_000;
  const current = VM_CREATION_STEPS.indexOf(rollback ? "provisioning" : provisionStep);
  const progress = VM_CREATION_STEPS.map((id, index) => {
    let status: SetupStepProgress["status"] = failed || rollback ? "skipped" : "pending";
    if (index < current) status = "completed";
    if (index === current) status = failed || rollback ? "failed" : "running";
    return { id, status, message: index === current ? row.error : null };
  });
  return (
    <div className="border-t border-border/50 pt-5">
      <h3 className="text-sm font-semibold" role="status">
        {failed ? copy.failed : rollback ? copy.rolling_back : copy.title}
      </h3>
      {cleanupRequired && (
        <p className="mt-1 text-sm text-muted-foreground">{copy.cleanup_required}</p>
      )}
      {!failed && (
        <p className="mt-1 text-sm text-muted-foreground">
          {delayed ? copy.awaitingWorker : copy.background}
        </p>
      )}
      <ServerProgressSteps steps={progress} running={!failed} labels={copy} />
    </div>
  );
}

type MachineRead = ReturnType<typeof useScopedResource<{ machine: ManagedMachine | null } | null>>;

export function VmProvisionSummary({
  row,
  live,
}: {
  row: ComputeDestinationSummary;
  live?: MachineRead;
}) {
  const { t, locale } = useI18n();
  const copy = t.servers.compute;
  const machine = live?.data?.machine;
  const consoleUrl = machine?.consoleUrl ?? row.providerConsoleUrl;
  const worker = row.provider === "cloudflare";
  const details = [
    [t.servers.providerPicker.region, row.region],
    ...(live
      ? [
          ["ID", machine?.id],
          [copy.size, machine?.size],
          [t.billing.sidebar.status, machine?.state],
        ]
      : worker
        ? []
        : [
            [copy.size, row.size],
            [t.servers.overview.disk, row.diskGiB + " GiB"],
          ]),
  ].filter(([, value]) => value);
  return (
    <Card className="border-border/50 p-5 shadow-none">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">
          {worker ? t.servers.accountInventory.resources : copy.vmDetails}
        </h2>
        {live && machine && !live.error && (
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label={t.actions.refresh}
            disabled={live.refreshing}
            onClick={live.refresh}
          >
            <Icon name="refresh" className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
      {live?.loading || live?.refreshing ? (
        <SkeletonList label={t.settings.common.loading} />
      ) : live && (live.error || !machine) ? (
        <div className="mt-4 space-y-3">
          <p role={live.error ? "alert" : "status"} className="text-sm text-muted-foreground">
            {live.error ?? copy.inventory.unavailable}
          </p>
          <Button variant="secondary" size="sm" onClick={live.refresh}>
            {t.servers.networks.retry}
          </Button>
        </div>
      ) : (
        <dl className="mt-4 space-y-3 text-sm">
          {details.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words text-end">
                <bdi>{value}</bdi>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {!live && !row.deleting && row.state !== "deleting" && row.updatedAt && (
        <dl className="mt-4 space-y-2 border-t border-border/50 pt-3 text-xs text-muted-foreground">
          {[
            [copy.provision.updated, row.updatedAt],
            [copy.provision.nextCheck, row.nextCheckAt],
          ].map(
            ([label, at]) =>
              at && (
                <div key={label} className="flex justify-between gap-3">
                  <dt>{label}</dt>
                  <dd>
                    <time dateTime={at}>
                      {new Date(at).toLocaleString(locale, {
                        dateStyle: "short",
                        timeStyle: "medium",
                      })}
                    </time>
                  </dd>
                </div>
              ),
          )}
        </dl>
      )}
      {row.state === "failed" && row.credentialId && (
        <Link
          href={integrationAccountHref(row.provider, row.credentialId, { from: "providers" })}
          className="mt-4 flex w-fit items-center gap-1.5 text-sm font-medium hover:underline"
        >
          {t.actions.completion.manageConnection}
          <Icon name="arrow-right" className="size-3.5 rtl:rotate-180" />
        </Link>
      )}
      {consoleUrl && (
        <a
          href={consoleUrl}
          target="_blank"
          rel="noreferrer"
          className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium hover:underline"
        >
          {copy.provision.console}
          <Icon name="external-link" className="size-3.5" />
        </a>
      )}
    </Card>
  );
}
