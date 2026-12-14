"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Icon as UiIcon } from "@repo/ui/icons";
import { changelogUrl } from "@repo/core";
import { useI18n, interpolate } from "@/components/i18n-provider";
import CopyCommand, { SELF_UPDATE_COMMAND } from "@/components/shared/CopyCommand";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { RuntimeSecurityDialog } from "./RuntimeSecurityDialog";
import { useSecurityBannerPreference } from "./useSecurityBannerPreference";
import type { UseUpdates } from "./useUpdates";

const SEVERITY = {
  critical: {
    border: "border-danger-border",
    bg: "bg-danger-bg",
    fg: "text-danger",
    Icon: "warning",
  },
  recommended: {
    border: "border-warning-border",
    bg: "bg-warning-bg",
    fg: "text-warning",
    Icon: "alert-circle",
  },
  info: { border: "border-primary/30", bg: "bg-primary/10", fg: "text-primary", Icon: "info" },
} as const;

export function ExternalLinkBtn({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-[13px] font-medium text-foreground underline-offset-4 hover:underline"
    >
      {children}
      <UiIcon name="external-link" className="size-3.5" />
    </a>
  );
}

export function AdvisoryBanner({
  updates,
  onViewSecurity,
  children,
}: {
  updates: UseUpdates;
  onViewSecurity?: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const w = t.widgets.updates;
  const router = useRouter();
  const securityBanners = useSecurityBannerPreference();
  const [reviewId, setReviewId] = useState<string | null>(null);
  const {
    state,
    runtimeAdvisories,
    desktop,
    mode,
    beginUpdate,
    dismissAdvisory,
    securityOverview,
    refresh,
  } = updates;
  const runtimeById = new Map(runtimeAdvisories.map((notice) => [notice.id, notice]));
  const advisory = state?.advisories.find((item) =>
    onViewSecurity ? runtimeById.has(item.id) : !runtimeById.has(item.id),
  );
  if (!advisory || (onViewSecurity && !securityBanners.enabled)) return children ?? null;
  const runtimeAdvisory = runtimeById.get(advisory.id);
  const manualReview = runtimeAdvisory?.manualReview === true;
  const affectedProjects = runtimeAdvisory?.projects ?? [];
  const affectedServers = runtimeAdvisory?.servers ?? [];
  const additionalResources =
    Math.max(0, affectedProjects.length - 3) + Math.max(0, affectedServers.length - 3);
  const runtimeSeverity =
    affectedProjects[0]?.findings[0]?.severity ?? affectedServers[0]?.findings[0]?.severity;
  const severityLabels = t.projectSettings.securityAdvisories.severity;
  const s = SEVERITY[advisory.severity];
  const Icon = s.Icon;
  const changelog = state?.latestChangelogUrl ?? changelogUrl();
  return (
    <div className={onViewSecurity ? "mb-5" : "px-4 pt-4 sm:px-6 sm:pt-6"}>
      <div className={`flex items-start gap-3 rounded-2xl border ${s.border} ${s.bg} px-4 py-3.5`}>
        <div className={`mt-0.5 shrink-0 ${s.fg}`}>
          <UiIcon name={Icon} className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={`text-[11px] font-semibold uppercase tracking-wide ${s.fg}`}>
              {manualReview
                ? t.projectSettings.securityAdvisories.manualReviewRequired
                : runtimeSeverity && Object.hasOwn(severityLabels, runtimeSeverity)
                  ? severityLabels[runtimeSeverity as keyof typeof severityLabels]
                  : w.severity[advisory.severity]}
            </span>
            <span className="text-[14px] font-semibold text-foreground">{advisory.title}</span>
          </div>
          {manualReview && (
            <p className="mt-1 text-[13px] text-muted-foreground">
              {t.projectSettings.securityAdvisories.manualReviewUnverified}
            </p>
          )}
          {runtimeAdvisory ? (
            <ul
              className="mt-2 flex flex-wrap gap-2 text-[13px]"
              aria-label={t.projectSettings.securityAdvisories.affected}
            >
              {affectedServers.slice(0, 3).map((server) => (
                <li
                  key={server.serverId}
                  className="min-w-0 break-words rounded-lg bg-background/30 px-2.5 py-1"
                >
                  {server.name}
                </li>
              ))}
              {affectedProjects.slice(0, 3).map((project) => (
                <li
                  key={project.projectId}
                  className="min-w-0 break-words rounded-lg bg-background/30 px-2.5 py-1"
                >
                  <span className="font-medium">{project.name}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    ·{" "}
                    {project.findings
                      .map((finding) =>
                        [finding.serviceName, ...finding.evidence].filter(Boolean).join(" · "),
                      )
                      .join("; ")}
                  </span>
                </li>
              ))}
              {additionalResources > 0 && <li className="self-center">+{additionalResources}</li>}
            </ul>
          ) : (
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
              {advisory.message}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {runtimeAdvisory && (
              <button
                type="button"
                onClick={() => setReviewId(advisory.id)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-foreground px-3 py-1.5 text-[13px] font-medium text-background transition-opacity hover:opacity-90"
              >
                {interpolate(
                  affectedServers.length
                    ? t.projectSettings.hostSecurity.reviewResources
                    : t.projectSettings.securityAdvisories.reviewApps,
                  {
                    count: affectedProjects.length + affectedServers.length,
                  },
                )}
                <UiIcon name="arrow-right" className="size-3.5" />
              </button>
            )}
            {advisory.action?.kind === "open-url" && advisory.action.url ? (
              <ExternalLinkBtn href={advisory.action.url}>{advisory.action.label}</ExternalLinkBtn>
            ) : advisory.action?.kind === "update" && desktop ? (
              <button
                type="button"
                onClick={beginUpdate}
                className="inline-flex items-center gap-1.5 rounded-lg bg-foreground px-3 py-1.5 text-[13px] font-medium text-background transition-opacity hover:opacity-90"
              >
                <UiIcon name="download" className="size-3.5" />
                {advisory.action.label}
              </button>
            ) : advisory.action?.kind === "update" && mode === "selfhosted" ? (
              // A server can't be updated from the browser — the control
              // plane upgrades itself through the CLI. Show the command
              // instead of dropping the action entirely, which left the
              // operator with a critical banner and no way to act on it.
              <CopyCommand command={SELF_UPDATE_COMMAND} />
            ) : null}
            {!runtimeAdvisory && (
              <ExternalLinkBtn href={changelog}>{w.viewChangelog}</ExternalLinkBtn>
            )}
            {onViewSecurity && (
              <button
                type="button"
                onClick={onViewSecurity}
                className="text-[13px] underline-offset-4 hover:underline"
              >
                {t.projectSettings.securityAdvisories.tab}
              </button>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {runtimeAdvisory && (
            <DropdownMenu
              trigger={<UiIcon name="settings" className="size-4" />}
              triggerLabel={t.projectSettings.securityAdvisories.bannerSettings}
              triggerClassName="rounded-lg p-1 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
              actions={[
                {
                  id: "hide-security-banners",
                  label: t.projectSettings.securityAdvisories.hideBanners,
                  onClick: () => securityBanners.setEnabled(false),
                },
                {
                  id: "security-banner-settings",
                  label: t.projectSettings.securityAdvisories.bannerSettings,
                  onClick: () => router.push("/settings?tab=notifications"),
                },
              ]}
            />
          )}
          <button
            type="button"
            onClick={() => dismissAdvisory(advisory.id)}
            aria-label={w.dismiss}
            className="shrink-0 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <UiIcon name="close" className="size-4" />
          </button>
        </div>
      </div>
      {reviewId === advisory.id && runtimeAdvisory && (
        <RuntimeSecurityDialog
          overview={{ ...securityOverview, projects: affectedProjects, servers: affectedServers }}
          onClose={() => setReviewId(null)}
          onChecked={refresh}
        />
      )}
    </div>
  );
}
