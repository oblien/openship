"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import WarningCallout from "@/components/shared/WarningCallout";
import type { ProjectUpdateStatus } from "@/lib/api/projects";

export type CommitTarget = { commitSha: string; updateRevision?: string };

type CommitUpdate = Extract<ProjectUpdateStatus, { mode: "commit" }>;

function CommitMessage({ message }: { message: string }) {
  const { t } = useI18n();
  const text = useRef<HTMLSpanElement>(null);
  const messageId = useId();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useEffect(() => {
    const element = text.current;
    if (!element || expanded) return;
    const measure = () => setOverflows(element.scrollWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [message, expanded]);

  const label = expanded
    ? t.projectSettings.appInstall.descLess
    : t.projectSettings.appInstall.descMore;
  return (
    <div className="mt-1.5 flex min-w-0 items-start gap-2 text-sm">
      <span
        id={messageId}
        ref={text}
        className={
          expanded
            ? "min-w-0 max-h-48 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
            : "min-w-0 truncate"
        }
      >
        {expanded ? message : message.split("\n", 1)[0]}
      </span>
      {(overflows || expanded || message.includes("\n")) && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={messageId}
          aria-label={label}
          title={label}
          onClick={() => setExpanded(!expanded)}
          className="shrink-0 rounded-md bg-foreground/[0.07] px-1.5 text-xs font-medium leading-5 hover:bg-foreground/[0.12]"
        >
          {expanded ? <Icon name="chevron-up" className="size-4" /> : overflows ? label : "…"}
        </button>
      )}
    </div>
  );
}

export function CommitUpdateNotice({
  update,
  multi,
  busy,
  pending,
  onDeploy,
  menu,
}: {
  update: CommitUpdate;
  multi: boolean;
  busy: boolean;
  pending?: CommitTarget;
  onDeploy: (target: CommitTarget) => void;
  menu: ReactNode;
}) {
  const { t, locale } = useI18n();
  const copy = t.projects.redeploy;
  const { changes, branch, deployedSha, latestSha, latestMessage } = update;
  if (!latestSha) return null;
  const revision = changes?.updateRevision;
  let summary: string | undefined;
  if (revision && changes.builds.length) {
    const services = new Intl.ListFormat(locale).format(changes.builds);
    summary = interpolate(copy.updateBuilds, { services });
  } else if (multi) {
    summary = !changes
      ? copy.scopeUnknown
      : changes.scope === "skip"
        ? copy.noBuilds
        : copy.fullBuild;
  }

  return (
    <WarningCallout
      icon="git-commit"
      title={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {copy.newCommitTitle}
          <span
            dir="ltr"
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 font-mono text-xs font-normal text-muted-foreground"
          >
            <Icon name="git-branch" className="size-3.5 shrink-0" />
            <span className="max-w-40 truncate" title={branch}>
              {branch}
            </span>
            {deployedSha && (
              <>
                <span className="ms-1">{deployedSha.slice(0, 7)}</span>
                <Icon name="arrow-right" className="size-3.5 shrink-0" />
              </>
            )}
            <span className="text-foreground">{latestSha.slice(0, 7)}</span>
          </span>
        </span>
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-x-5 gap-y-3">
        <div className="min-w-0 flex-[1_1_17rem]">
          {latestMessage?.trim() && (
            <CommitMessage key={latestSha} message={latestMessage.trim()} />
          )}
          {(changes || summary) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
              {changes && (
                <span>
                  {changes.fileCount === 1
                    ? copy.oneFileChanged
                    : interpolate(copy.filesChanged, { count: changes.fileCount })}
                </span>
              )}
              {changes && summary && <span aria-hidden="true">·</span>}
              {summary && (
                <span className="min-w-0 font-medium text-foreground/80 [overflow-wrap:anywhere]">
                  {summary}
                </span>
              )}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onDeploy({ commitSha: latestSha })}
            className={`h-9 rounded-xl px-3.5 text-sm font-medium transition-colors disabled:opacity-60 ${
              revision
                ? "bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.1]"
                : "bg-primary text-primary-foreground hover:bg-primary/90"
            }`}
          >
            {pending && !pending.updateRevision
              ? copy.deploying
              : multi || revision
                ? copy.redeployAll
                : copy.redeployLatest}
          </button>
          {revision && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onDeploy({ commitSha: latestSha, updateRevision: revision })}
              className="inline-flex h-9 items-center gap-2 rounded-xl bg-primary px-3.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
            >
              {pending?.updateRevision ? copy.deploying : t.projects.card.updateAvailable}
              <Icon name="arrow-right" className="size-4 rtl:rotate-180" />
            </button>
          )}
          {menu}
        </div>
      </div>
    </WarningCallout>
  );
}
