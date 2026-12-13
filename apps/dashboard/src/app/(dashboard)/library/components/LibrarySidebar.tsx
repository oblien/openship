"use client";

import Link from "next/link";
import { GITEA_PROVIDER } from "@repo/core";
import { Icon as UiIcon } from "@repo/ui/icons";
import { AppLogo } from "@repo/ui/app-logo";
import type { GitConnection } from "@/context/GitContext";
import { usePlatform } from "@/context/PlatformContext";
import { GitConnectionStatusRow } from "@/components/git/GitConnectionStatusRow";
import { GitProviderSelect } from "@/components/git/GitProviderSelect";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/i18n-provider";
import type { RepoPageMeta } from "../useLibraryRepos";

interface LibrarySidebarProps {
  connection: GitConnection;
  counts: Pick<RepoPageMeta, "total" | "publicCount" | "privateCount">;
  showProviderSelect: boolean;
  onImportClone(): void;
}

export function LibrarySidebar({ connection, counts, showProviderSelect, onImportClone }: LibrarySidebarProps) {
  const { t } = useI18n();
  const { selfHosted } = usePlatform();
  const hosted = showProviderSelect && connection.definition.id === GITEA_PROVIDER.id;
  return (
    <aside
      aria-label={t.library.sidebar.connection}
      className="contents lg:sticky lg:top-6 lg:col-start-2 lg:row-start-1 lg:flex lg:flex-col lg:gap-4 lg:self-start"
    >
      <section
        className={`rounded-2xl bg-card p-5 ${showProviderSelect ? "order-first" : "order-last"}`}
      >
        <div className="-mt-1 mb-3 flex min-w-0 items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
            {!showProviderSelect && <UiIcon name={connection.icon} className="size-4 shrink-0" />}
            <span className="truncate">
              {showProviderSelect ? t.library.sidebar.connection : connection.definition.name}
            </span>
          </h2>
          <Link
            href={connection.settingsHref}
            aria-label={t.actions.completion.manageConnection}
            title={t.actions.completion.manageConnection}
            className="-me-2 inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <UiIcon name="settings" className="size-4" />
          </Link>
        </div>
        {showProviderSelect && <GitProviderSelect segmented />}
        <div className="@container/git-identity mt-4 min-w-0">
          {connection.renderConnectionStatus?.() ?? (
            <GitConnectionStatusRow
              brand={connection.loading ? undefined : connection.definition.id}
              icon={connection.loading ? "spinner" : connection.icon}
              label={connection.definition.name}
              sublabel={
                connection.loading
                  ? t.library.sidebar.checking
                  : connection.connected
                    ? connection.selectedOwner || undefined
                    : t.library.sidebar.notConnected
              }
              connected={connection.connected && !connection.loading}
            />
          )}
        </div>
        {hosted && (
          <div className="mt-4 space-y-1 border-t border-border/50 pt-3">
            {selfHosted && (
              <Button asChild variant="ghost" className="w-full justify-start gap-3 px-2 text-foreground">
                <Link href={`${connection.settingsHref}&view=apps`}>
                  <AppLogo appId="github" icon="github" className="size-4 shrink-0" />
                  <span className="truncate">{t.settings.githubSources.title}</span>
                  <UiIcon name="chevron-right" className="ms-auto size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden="true" />
                </Link>
              </Button>
            )}
            <Button type="button" variant="ghost" onClick={onImportClone} className="h-auto w-full justify-start gap-3 whitespace-normal px-2 text-start text-foreground">
              <UiIcon name="git-branch" className="size-4 shrink-0" aria-hidden="true" />
              <span>
                {t.library.sidebar.customGit}
                <span className="block text-xs font-normal text-muted-foreground">{t.library.sidebar.importClone}</span>
              </span>
              <UiIcon name="chevron-right" className="ms-auto size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden="true" />
            </Button>
          </div>
        )}
      </section>
      {showProviderSelect && connection.connected && counts.total > 0 && (
        <div className="order-last rounded-2xl bg-card p-5">
          <div className="flex items-center gap-2 mb-4">
            <UiIcon name="book" className="size-4 text-muted-foreground" />
            <h3 className="font-semibold text-foreground text-sm">{t.library.sidebar.overview}</h3>
          </div>
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center">
                  <UiIcon name="git-branch" className="size-4 text-primary" />
                </div>
                <span className="text-sm text-muted-foreground">{t.library.sidebar.total}</span>
              </div>
              <span className="text-lg font-semibold text-foreground">{counts.total}</span>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-blue-500/10 flex items-center justify-center">
                  <UiIcon name="globe" className="size-4 text-blue-500" />
                </div>
                <span className="text-sm text-muted-foreground">{t.library.sidebar.public}</span>
              </div>
              <span className="text-lg font-semibold text-foreground">{counts.publicCount}</span>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-orange-500/10 flex items-center justify-center">
                  <UiIcon name="lock" className="size-4 text-orange-500" />
                </div>
                <span className="text-sm text-muted-foreground">{t.library.sidebar.private}</span>
              </div>
              <span className="text-lg font-semibold text-foreground">{counts.privateCount}</span>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
