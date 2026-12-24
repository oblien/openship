"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

/**
 * On-demand DNS auto-configure — the button that writes a domain's records
 * through a connected provider instead of asking the operator to
 * paste them. Shared by the deployment domain flow and the mail admin DNS tab.
 *
 * Nothing is written until the operator presses. `plan` is a read-only dry-run
 * that says, per record, exactly what apply would do (add / update / repoint /
 * already-in-place / conflict) so the press is informed and atomic — in-sync
 * records are skipped and records we don't own are never clobbered.
 *
 * `AutoDnsView` is pure/presentational (server-renderable, tested directly with
 * fixtures); `AutoDnsPanel` wraps it with the `useAutoDns` fetching hook.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { getCredentialProvider } from "@repo/core";

import { useI18n, interpolate } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { DnsProviderConnectModal } from "@/components/domains/DnsProviderConnectModal";
import { useModal } from "@/context/ModalContext";
import { getApiErrorMessage } from "@/lib/api/client";
import type { DnsPlanResult, DnsProvisionResult, RecordPlanAction } from "@/lib/api/dns";

/* ── Hook ──────────────────────────────────────────────────────────── */

export interface UseAutoDns {
  loading: boolean;
  plan: DnsPlanResult | null;
  loadError: string | null;
  applying: boolean;
  result: DnsProvisionResult | null;
  applyError: string | null;
  apply: () => void;
  reload: () => void;
}

/**
 * Drive one panel: fetch the plan on mount (and whenever `reloadKey` changes —
 * a domain switch), apply on press, then re-plan so the rows reflect reality.
 */
export function useAutoDns(
  planFn: () => Promise<DnsPlanResult>,
  applyFn: ((plan: DnsPlanResult) => Promise<DnsProvisionResult>) | undefined,
  reloadKey?: string,
  refreshKey?: number,
): UseAutoDns {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [plan, setPlan] = useState<DnsPlanResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<DnsProvisionResult | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const busy = useRef(false);
  const scope = useRef<object | null>(null);

  useEffect(() => {
    scope.current = {};
    busy.current = false;
    setPlan(null);
    setApplying(false);
    return () => {
      scope.current = null;
    };
  }, [reloadKey]);

  useEffect(() => {
    setResult(null);
    setApplyError(null);
  }, [reloadKey, refreshKey]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    planFn()
      .then((p) => {
        if (!cancelled) setPlan(p);
      })
      .catch((err) => {
        if (!cancelled) {
          setPlan(null);
          setLoadError(getApiErrorMessage(err, t.autoDns.unavailableDesc));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // planFn is a fresh closure each render; the panel keys re-fetch on reloadKey/nonce.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey, refreshKey, nonce]);

  const reload = useCallback(() => {
    setResult(null);
    setApplyError(null);
    setNonce((n) => n + 1);
  }, []);

  const apply = useCallback(() => {
    if (!scope.current || busy.current || loading || !applyFn || plan?.status !== "matched") return;
    busy.current = true;
    const activeScope = scope.current;
    setApplying(true);
    setApplyError(null);
    applyFn(plan)
      .then((r) => {
        if (scope.current !== activeScope) return;
        setResult(r);
        // Re-plan so the rows show the post-apply truth (in-sync, or the
        // conflict that survived) without a manual refresh.
        // Keep the provider's failure visible until the operator checks again.
        if (!plan.planId || r.provisioned) setNonce((n) => n + 1);
      })
      .catch((err) => {
        if (scope.current === activeScope) {
          setApplyError(getApiErrorMessage(err, t.autoDns.applyFailed));
          if (plan.planId) setNonce((n) => n + 1);
        }
      })
      .finally(() => {
        if (scope.current !== activeScope) return;
        busy.current = false;
        setApplying(false);
      });
  }, [applyFn, loading, plan, t.autoDns.applyFailed]);

  return { loading, plan, loadError, applying, result, applyError, apply, reload };
}

/* ── Presentational view ───────────────────────────────────────────── */

const WRITABLE: RecordPlanAction[] = ["create", "update", "adopt"];

function actionBadgeClass(action: RecordPlanAction): string {
  switch (action) {
    case "in-sync":
      return "bg-success-bg text-success";
    case "adopt":
      return "bg-warning-bg text-warning";
    case "conflict":
      return "bg-danger-bg text-danger";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function outcomeBadgeClass(outcome: "applied" | "skipped" | "failed"): string {
  switch (outcome) {
    case "applied":
      return "bg-success-bg text-success";
    case "failed":
      return "bg-danger-bg text-danger";
    default:
      return "bg-muted text-muted-foreground";
  }
}

/** The catalogue's brand label ("DigitalOcean"), so an id is never title-cased by guess. */
function displayProvider(provider?: string): string {
  if (!provider) return "";
  return (
    getCredentialProvider(provider)?.label ?? provider.charAt(0).toUpperCase() + provider.slice(1)
  );
}

export interface AutoDnsViewProps {
  loading: boolean;
  plan: DnsPlanResult | null;
  loadError: string | null;
  applying: boolean;
  result: DnsProvisionResult | null;
  applyError: string | null;
  onApply: () => void;
  onReload: () => void;
  onConnect?: () => void;
  selectedConnection?: boolean;
  /** New domains can connect a provider, but records are applied once saved. */
  canConfigure?: boolean;
}

export function AutoDnsView({
  loading,
  plan,
  loadError,
  applying,
  result,
  applyError,
  onApply,
  onReload,
  onConnect,
  selectedConnection,
  canConfigure = true,
}: AutoDnsViewProps) {
  const { t } = useI18n();
  const c = t.autoDns;

  const shell = "min-w-0 rounded-2xl bg-card p-4";

  if (loading && !plan) {
    return (
      <div className={`${shell} flex items-center gap-2`}>
        <UiIcon name="spinner" className="size-4 animate-spin text-muted-foreground" />
        <span className="text-sm text-muted-foreground">{c.checking}</span>
      </div>
    );
  }

  // Couldn't even read the plan (network/API). Same shape as `unavailable`.
  if (loadError && !plan) {
    return (
      <div className={shell}>
        <Notice title={c.unavailableTitle} desc={loadError} />
        <div className="mt-3">
          <RetryButton onClick={onReload} label={c.retry} />
        </div>
      </div>
    );
  }

  if (!plan) return null;

  if (plan.status === "none" && selectedConnection) {
    return (
      <div className={`${shell} flex flex-wrap items-center justify-between gap-3`}>
        <p role="status" className="text-sm text-muted-foreground">{c.zonePicker.noMatches} {c.noProviderDesc}</p>
        <RetryButton onClick={onReload} label={c.checkAgain} />
      </div>
    );
  }

  if (plan.status === "none") {
    return (
      <div className={shell}>
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
            <UiIcon name="globe" className="size-4 text-muted-foreground" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">{c.noProviderTitle}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {c.noProviderDesc}
            </p>
            <Button
              type="button"
              variant="secondary"
              className="mt-3"
              disabled={loading}
              onClick={onConnect}
            >
              {c.connect}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (plan.status === "unauthorized") {
    return (
      <div className={shell}>
        <Notice title={c.unauthorizedTitle} desc={plan.reason || c.unauthorizedDesc} />
        <Button
          type="button"
          variant="secondary"
          className="mt-3"
          disabled={loading}
          onClick={onConnect ?? onReload}
        >
          {onConnect ? c.reconnect : c.checkAgain}
        </Button>
      </div>
    );
  }

  if (plan.status === "unavailable") {
    return (
      <div className={shell}>
        <Notice title={c.unavailableTitle} desc={plan.reason || c.unavailableDesc} />
        <div className="mt-3">
          <RetryButton onClick={onReload} label={c.retry} />
        </div>
      </div>
    );
  }

  // status === "matched"
  const records = plan.records;
  const allInSync = records.length > 0 && records.every((r) => r.action === "in-sync");
  const writable = records.filter((r) => WRITABLE.includes(r.action));
  const canApply = canConfigure && writable.length > 0 && !applying && !loading;

  return (
    <div className="@container/plan min-w-0" aria-busy={loading || applying}>
      <div className="flex items-center gap-2">
        <UiIcon name="shield-check" className="size-4 shrink-0 text-success" />
        <p className="min-w-0 break-words text-sm font-medium text-foreground">
          {interpolate(c.managedBy, {
            provider: displayProvider(plan.provider),
            zone: plan.zoneName || "",
          })}
        </p>
      </div>

      {!selectedConnection && plan.credentialName && (
        <p className="mt-1 text-xs text-muted-foreground">
          {t.autoDns.connection.connection} · {plan.credentialName}
        </p>
      )}

      {!canConfigure && <p className="mt-2 text-xs text-muted-foreground">{c.preDeployHint}</p>}

      {/* Before apply: the plan. After apply: the outcome log. */}
      {result ? (
        <ul className="mt-3 grid min-w-0 grid-cols-1 gap-3 @min-[42rem]/plan:grid-cols-2 [&>li:only-child]:col-span-full">
          {result.records.map((r, i) => (
            <li
              key={`${r.type}-${r.name}-${i}`}
              className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-2xl bg-card p-4"
            >
              <div className="min-w-0">
                <p dir="ltr" className="min-w-0 break-all font-mono text-[13px] leading-relaxed text-foreground">{r.name}</p>
                {r.error && <p className="mt-0.5 text-xs text-danger break-words">{r.error}</p>}
              </div>
              <span className="flex items-center gap-2 shrink-0">
                <span className="font-mono text-xs uppercase text-muted-foreground">{r.type}</span>
                <span
                  className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${outcomeBadgeClass(r.outcome)}`}
                >
                  {r.outcome === "applied"
                    ? c.outcomeApplied
                    : r.outcome === "failed"
                      ? c.outcomeFailed
                      : c.outcomeSkipped}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <ul className="mt-3 grid min-w-0 grid-cols-1 gap-3 @min-[42rem]/plan:grid-cols-2 [&>li:only-child]:col-span-full">
          {records.map((r, i) => (
            <li key={`${r.type}-${r.name}-${i}`} className="min-w-0 rounded-2xl bg-card p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <span className="rounded-md bg-muted px-2 py-1 font-mono text-xs font-medium uppercase">{r.type}</span>
                  {r.priority !== undefined && (
                    <span className="text-xs text-muted-foreground">
                      {interpolate(t.widgets.shared.dnsRecords.priority, { n: String(r.priority) })}
                    </span>
                  )}
                </span>
                  <span
                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${actionBadgeClass(r.action)}`}
                  >
                    {actionLabel(r.action, c)}
                  </span>
              </div>
              <p dir="ltr" className="break-all font-mono text-[13px] leading-relaxed">{r.name}</p>
              {WRITABLE.includes(r.action) && (
                <dl className="mt-2 space-y-1 text-xs">
                  {r.current !== undefined && (
                    <div>
                      <dt className="text-muted-foreground">{c.currentValue}</dt>
                      <dd className="break-all font-mono text-foreground" dir="ltr">
                        {r.current}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-muted-foreground">{c.desiredValue}</dt>
                    <dd className="break-all font-mono text-foreground" dir="ltr">
                      {r.desired}
                    </dd>
                  </div>
                </dl>
              )}
              {r.action === "conflict" && (
                <p className="mt-1 text-xs text-muted-foreground">{c.conflictNote}</p>
              )}
            </li>
          ))}
        </ul>
      )}

      {applyError && (
        <p role="alert" className="mt-2 text-sm text-danger break-words">
          {applyError}
        </p>
      )}
      {result?.reason && (
        <p role="status" className="mt-2 text-sm text-muted-foreground break-words">
          {result.reason}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {allInSync ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success">
            <UiIcon name="check-circle" className="size-3.5" />
            {c.allInPlace}
          </span>
        ) : canConfigure && writable.length > 0 && !(result && plan.planId) ? (
          <Button type="button" onClick={onApply} disabled={!canApply}>
            {applying ? (
              <UiIcon name="spinner" className="size-3.5 animate-spin" />
            ) : (
              <UiIcon name="shield-check" className="size-3.5" />
            )}
            {applying ? c.applying : result ? c.reapply : c.apply}
          </Button>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={loading || applying}
          onClick={onReload}
        >
          <UiIcon
            name={loading ? "spinner" : "refresh"}
            className={`size-3.5${loading ? " animate-spin" : ""}`}
          />
          {c.checkAgain}
        </Button>

        {result && !applying && (
          <span className="text-xs text-muted-foreground">
            {result.provisioned ? c.resultDone : c.resultPartial}
          </span>
        )}
      </div>
    </div>
  );
}

function actionLabel(
  action: RecordPlanAction,
  c: ReturnType<typeof useI18n>["t"]["autoDns"],
): string {
  switch (action) {
    case "create":
      return c.actionCreate;
    case "update":
      return c.actionUpdate;
    case "adopt":
      return c.actionAdopt;
    case "conflict":
      return c.actionConflict;
    default:
      return c.actionInSync;
  }
}

function Notice({ title, desc }: { title: string; desc?: string }) {
  return (
    <div className="flex items-start gap-3">
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning-bg">
        <UiIcon name="warning" className="size-4 text-warning" />
      </span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {desc && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{desc}</p>}
      </div>
    </div>
  );
}

function RetryButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <Button type="button" onClick={onClick} variant="secondary">
      <UiIcon name="refresh" className="size-3" />
      {label}
    </Button>
  );
}

/* ── Container ─────────────────────────────────────────────────────── */

export interface AutoDnsPanelProps {
  plan: () => Promise<DnsPlanResult>;
  apply?: (plan: DnsPlanResult) => Promise<DnsProvisionResult>;
  /** Re-plan when this changes (e.g. the selected mail domain). */
  reloadKey?: string;
  /** Refresh the plan without resetting an in-flight write for this domain. */
  refreshKey?: number;
  hostname?: string;
  connection?: { reconnect?: () => void };
  onConnected?: () => void;
  onApplyingChange?: (hostname: string, applying: boolean) => void;
}

export function AutoDnsPanel({
  plan,
  apply,
  reloadKey,
  refreshKey,
  hostname,
  connection,
  onConnected,
  onApplyingChange,
}: AutoDnsPanelProps) {
  const s = useAutoDns(plan, apply, reloadKey, refreshKey);
  const { showModal, hideModal } = useModal();
  useEffect(() => {
    if (hostname) onApplyingChange?.(hostname, s.applying);
    return () => {
      if (hostname) onApplyingChange?.(hostname, false);
    };
  }, [hostname, onApplyingChange, s.applying]);
  const connect = () => {
    let id = "";
    id = showModal({
      width: "100%",
      maxWidth: "520px",
      showCloseButton: false,
      closable: false,
      customContent: (
        <DnsProviderConnectModal
          hostname={hostname}
          reconnect={s.plan?.status === "unauthorized"}
          rejectedCredentialId={s.plan?.status === "unauthorized" ? s.plan.credentialId : undefined}
          rejectedProvider={s.plan?.status === "unauthorized" ? s.plan.provider : undefined}
          onClose={() => hideModal(id)}
          onConnected={() => {
            hideModal(id);
            s.reload();
            onConnected?.();
          }}
        />
      ),
    });
  };
  return (
    <AutoDnsView
      loading={s.loading}
      plan={s.plan}
      loadError={s.loadError}
      applying={s.applying}
      result={s.result}
      applyError={s.applyError}
      onApply={s.apply}
      onReload={s.reload}
      selectedConnection={!!connection}
      onConnect={connection ? connection.reconnect : connect}
      canConfigure={!!apply}
    />
  );
}

export default AutoDnsPanel;
