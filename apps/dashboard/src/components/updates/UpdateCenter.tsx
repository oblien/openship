"use client";

import { useState } from "react";
import { Icon as UiIcon } from "@repo/ui/icons";
import { changelogUrl } from "@repo/core";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { AdvisoryBanner, ExternalLinkBtn } from "./AdvisoryBanner";
import type { UseUpdates } from "./useUpdates";

/** Installation updates and operator announcements in the dashboard shell. */
export function UpdateCenter({ updates }: { updates: UseUpdates }) {
  const {
    state,
    latest,
    desktop,
    whatsNewVersion,
    dismissWhatsNew,
    beginUpdate,
    updatePhase,
    updateProgress,
    updateError,
  } = updates;
  const { t } = useI18n();
  const w = t.widgets.updates;
  const [notesOpen, setNotesOpen] = useState(false);
  // An in-flight download/install owns the top surface — suppress the advisory
  // banner so we never stack it next to its own progress bar.
  const updating = desktop && updatePhase !== "idle";
  const updatingVersion = state?.latestVersion ?? latest?.version ?? "";
  const pct = Math.round(Math.min(1, Math.max(0, updateProgress)) * 100);
  const changelog = state?.latestChangelogUrl ?? changelogUrl();
  const whatsNewChangelog = whatsNewVersion ? changelogUrl(`v${whatsNewVersion}`) : changelog;

  return (
    <>
      {/* ── In-app update progress (desktop) ────────────────────────── */}
      {updating && (
        <div className="px-4 pt-4 sm:px-6 sm:pt-6">
          <div className="rounded-2xl border border-border/60 bg-card px-4 py-3">
            {updatePhase === "error" ? (
              <div className="flex items-center gap-3">
                <UiIcon name="alert-circle" className="size-5 shrink-0 text-danger" />
                <div className="min-w-0 flex-1">
                  <p className="text-[13.5px] font-semibold text-foreground">{w.updateFailed}</p>
                  {updateError && (
                    <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
                      {updateError}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={beginUpdate}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-foreground px-3 py-1.5 text-[13px] font-medium text-background transition-opacity hover:opacity-90"
                >
                  <UiIcon name="download" className="size-3.5" />
                  {w.retry}
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-3">
                  {updatePhase === "installing" ? (
                    <UiIcon name="spinner" className="size-5 shrink-0 animate-spin text-primary" />
                  ) : (
                    <UiIcon name="download" className="size-5 shrink-0 text-primary" />
                  )}
                  <p className="min-w-0 flex-1 text-[13.5px] text-foreground">
                    {updatePhase === "installing"
                      ? w.installing
                      : interpolate(w.downloading, { version: updatingVersion })}
                    {updatePhase === "downloading" && (
                      <span className="text-muted-foreground"> · {pct}%</span>
                    )}
                  </p>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-foreground/10">
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-150"
                    style={{ width: updatePhase === "installing" ? "100%" : `${pct}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {!updating && <AdvisoryBanner updates={updates} />}

      {/* ── "What's new" card (once, after an update) ───────────────── */}
      {whatsNewVersion && (
        <div className="fixed bottom-4 end-4 z-50 w-[360px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-border/60 bg-popover/90 shadow-2xl backdrop-blur-xl">
          <div className="flex items-start gap-3 px-4 py-4">
            <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <UiIcon name="sparkles" className="size-4.5" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold text-foreground">
                {interpolate(w.updatedTo, { version: whatsNewVersion })}
              </p>
              <p className="mt-0.5 text-[12.5px] leading-relaxed text-muted-foreground">
                {latest?.version === whatsNewVersion && latest.notes ? w.seeChanges : w.onLatest}
              </p>
              <div className="mt-2.5 flex items-center gap-3">
                {latest?.notes && latest.version === whatsNewVersion && (
                  <button
                    type="button"
                    onClick={() => setNotesOpen(true)}
                    className="text-[13px] font-medium text-foreground underline-offset-4 hover:underline"
                  >
                    {w.whatsNew}
                  </button>
                )}
                <ExternalLinkBtn href={whatsNewChangelog}>{w.changelog}</ExternalLinkBtn>
              </div>
            </div>
            <button
              type="button"
              onClick={dismissWhatsNew}
              aria-label={w.dismiss}
              className="shrink-0 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <UiIcon name="close" className="size-4" />
            </button>
          </div>
        </div>
      )}

      {/* ── Changelog details modal ─────────────────────────────────── */}
      {notesOpen && latest && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          onClick={() => setNotesOpen(false)}
        >
          <div
            className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-border/60 bg-card shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border/50 px-5 py-4">
              <h3 className="text-[15px] font-semibold text-foreground">
                {interpolate(w.whatsNewIn, { version: latest.version })}
              </h3>
              <button
                type="button"
                onClick={() => setNotesOpen(false)}
                aria-label={w.close}
                className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <UiIcon name="close" className="size-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto whitespace-pre-wrap break-words px-5 py-4 font-mono text-[12.5px] leading-relaxed text-muted-foreground">
              {latest.notes?.trim() || w.noNotes}
            </pre>
            <div className="border-t border-border/50 px-5 py-3">
              <ExternalLinkBtn href={changelog}>{w.viewChangelog}</ExternalLinkBtn>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
