import Link from "next/link";
import { COMPUTE_PROVIDERS } from "@repo/core";
import type { ComputeDestinationSummary } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { ServerProgressSteps } from "@/components/servers/ServerProgressSteps";
import { Button } from "@/components/ui/button";
import { providerHref } from "@/lib/integration-navigation";

export function ResourceDeletion({
  row,
  busy,
  error,
  retry,
}: {
  row: ComputeDestinationSummary;
  busy: boolean;
  error: string | null;
  retry: () => void;
}) {
  const { t, locale } = useI18n();
  const copy = t.servers.compute.deletion;
  const failed = row.state === "failed";
  const provider = COMPUTE_PROVIDERS[row.provider].label;
  const delayed = !!row.updatedAt && Date.now() - Date.parse(row.updatedAt) > 180_000;
  const lastCheck = row.updatedAt && new Date(row.updatedAt);
  return (
    <section className="min-w-0 overflow-hidden rounded-2xl bg-card">
      <header className="flex items-start gap-3 border-b border-border/50 p-5">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted text-muted-foreground">
          <Icon name="trash" className="size-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <h2 className="break-words text-lg font-semibold" role="status">
            {(failed ? copy.failed : copy.title).replace("{name}", () => row.name)}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {failed ? copy.unconfirmed : copy.background}
          </p>
        </div>
      </header>
      <div className="px-5 pb-5">
        <ServerProgressSteps
          running={!failed}
          labels={{
            disable: copy.disable,
            remove: copy.remove.replace("{provider}", provider),
          }}
          steps={[
            { id: "disable", status: "completed", message: null },
            {
              id: "remove",
              status: failed ? "failed" : "running",
              message:
                row.error ||
                (!failed && delayed ? t.servers.compute.provision.awaitingWorker : null),
            },
          ]}
        />
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border/50 px-5 py-4">
        <div className="flex flex-wrap items-center gap-2">
          {failed && (
            <Button size="sm" disabled={busy} onClick={retry}>
              <Icon
                name={busy ? "spinner" : "refresh"}
                className={busy ? "motion-safe:animate-spin" : undefined}
                aria-hidden
              />
              {t.servers.networks.managed.retryCleanup}
            </Button>
          )}
          <Button asChild size="sm" variant={failed ? "secondary" : "default"}>
            <Link href={providerHref(row.provider, row.credentialId ?? undefined)}>
              {copy.account}
              <Icon name="arrow-right" className="rtl:rotate-180" aria-hidden />
            </Link>
          </Button>
        </div>
        {lastCheck && (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Icon name="clock" className="size-3.5" aria-hidden />
            {t.servers.compute.provision.updated}
            <time dateTime={row.updatedAt} title={lastCheck.toLocaleString(locale)}>
              {lastCheck.toLocaleTimeString(locale, { timeStyle: "medium" })}
            </time>
          </span>
        )}
      </footer>
    </section>
  );
}
