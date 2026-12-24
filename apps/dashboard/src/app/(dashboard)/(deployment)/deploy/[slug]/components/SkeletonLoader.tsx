"use client";

import { useI18n } from "@/components/i18n-provider";
import { Icon } from "@repo/ui/icons";
import { ComposeServiceSkeleton } from "@/components/import-project/ComposeServiceSkeleton";
import { providerChoiceGrid } from "@/components/shared/ProviderChoiceCards";
import { PageContainer } from "@/components/ui/PageContainer";
import { SkeletonBlock, SkeletonRegion, SkeletonRow } from "@/components/ui/Skeleton";
import { cn } from "@/lib/utils";
import {
  ProjectNameCard,
  SetupColumns,
  SetupSidebar,
  SetupViewSwitch,
  SourceCard,
  type SetupView,
} from "./SetupLayout";

type LoadingSource =
  | { kind: "repo"; owner: string; repo: string; branch?: string }
  | { kind: "local"; path: string }
  | { kind: "settings"; label?: string }
  | null;

interface SkeletonLoaderProps {
  source: LoadingSource;
  view: SetupView;
  onViewChange: (view: SetupView) => void;
  configureFirst: boolean;
  reviewCompose: boolean;
  providerSlots: number;
}

function DestinationSkeleton({ providerSlots }: { providerSlots: number }) {
  const { t } = useI18n();
  return (
    <div className="@container/options space-y-4 rounded-2xl bg-card p-5">
      <p className="text-sm font-semibold">{t.billing.workspaces.destination}</p>
      {providerSlots > 0 && (
        <div className={cn(providerChoiceGrid(providerSlots), "border-b border-border/50 pb-4")}>
          {Array.from({ length: providerSlots }, (_, index) => (
            <div key={index} className="flex items-center gap-3 rounded-xl bg-muted/50 p-3.5">
              <SkeletonBlock className="size-10 shrink-0 rounded-xl" />
              <div className="min-w-0 flex-1 space-y-2">
                <SkeletonBlock className="h-3.5 w-2/3" />
                <SkeletonBlock className="h-3 w-full" />
              </div>
              <SkeletonBlock className="size-4 shrink-0 rounded-full" />
            </div>
          ))}
        </div>
      )}
      <SkeletonBlock className="h-16 rounded-xl" />
    </div>
  );
}

function ConfigurationSkeleton({ compose }: { compose: boolean }) {
  return (
    <>
      {compose ? (
        <>
          <div className="rounded-2xl bg-card px-5 py-4">
            <SkeletonRow />
          </div>
          <ComposeServiceSkeleton />
        </>
      ) : (
        <>
          <div className="space-y-5 rounded-2xl bg-card p-5">
            <SkeletonBlock className="h-4 w-24" />
            <div className="p-3.5">
              <SkeletonRow />
            </div>
          </div>
          <div className="space-y-5 rounded-2xl bg-card p-5">
            <SkeletonRow />
            {["w-32", "w-28", "w-24"].map((width) => (
              <div key={width} className="space-y-2">
                <SkeletonBlock className={cn("h-3", width)} />
                <SkeletonBlock className="h-11 rounded-xl" />
              </div>
            ))}
          </div>
        </>
      )}
      <div className="rounded-2xl bg-card p-5">
        <SkeletonRow />
      </div>
    </>
  );
}

function StepsSkeleton({ configureFirst }: { configureFirst: boolean }) {
  const current = configureFirst ? 1 : 0;
  return (
    <ol aria-hidden="true" className="space-y-1 rounded-2xl bg-card p-3">
      {["w-24", "w-28", "w-16", "w-24", "w-14"].map((width, index) => (
        <li
          key={index}
          className={cn(
            "relative flex h-15 items-center gap-3 rounded-xl px-3",
            "after:absolute after:start-[1.625rem] after:top-12 after:h-7 after:w-px after:bg-border last:after:hidden",
            index === current && "bg-primary/5",
          )}
        >
          <SkeletonBlock
            className={cn("size-7 shrink-0 rounded-full", index === current && "bg-foreground/20")}
          />
          <div className="space-y-2">
            <SkeletonBlock className={cn("h-3.5", width)} />
            {index < current && <SkeletonBlock className="h-3 w-32" />}
          </div>
        </li>
      ))}
    </ol>
  );
}

export default function SkeletonLoader({
  source,
  view,
  onViewChange,
  configureFirst,
  reviewCompose,
  providerSlots,
}: SkeletonLoaderProps) {
  const { t } = useI18n();
  const copy = t.deploy.skeleton;
  const guided = view === "guided";
  const destination = guided && !configureFirst;
  const label =
    source?.kind === "repo"
      ? `${source.owner}/${source.repo}`
      : source?.kind === "local"
        ? source.path
        : source?.label;
  const branch = source?.kind === "repo" ? source.branch : undefined;
  const status =
    source?.kind === "settings" ? copy.settings1 : source?.kind === "local" ? copy.local1 : copy.repo2;
  const sourceCard = (
    <SourceCard>
      <div className="flex items-center gap-3">
        <SkeletonBlock className="size-4 shrink-0 rounded-full" />
        {label ? (
          <p className="truncate text-sm font-medium" dir="auto">
            {label}
          </p>
        ) : (
          <SkeletonBlock className="h-5 w-2/3" />
        )}
      </div>
      {branch ? (
        <div className="mt-3 flex h-10 items-center gap-2 rounded-xl bg-muted/30 px-3 text-sm">
          <Icon name="git-branch" aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <bdi className="truncate">{branch}</bdi>
        </div>
      ) : (
        <SkeletonBlock className="mt-3 h-10 rounded-xl" />
      )}
    </SourceCard>
  );

  return (
    <PageContainer className="@container/setup">
      <SetupColumns>
        <SkeletonRegion
          label={[status, label, branch].filter(Boolean).join(" · ")}
          className="min-w-0 space-y-5"
        >
          {(!guided || destination) && (
            <ProjectNameCard loading>
              <SkeletonBlock className="h-11 rounded-xl" />
            </ProjectNameCard>
          )}
          {!guided && <SkeletonBlock className="h-12 rounded-xl" />}
          {destination ? (
            <DestinationSkeleton providerSlots={providerSlots} />
          ) : (
            <ConfigurationSkeleton compose={reviewCompose} />
          )}
        </SkeletonRegion>
        <SetupSidebar>
          <SetupViewSwitch view={view} onChange={onViewChange} />
          {guided ? <StepsSkeleton configureFirst={configureFirst} /> : sourceCard}
          <div className="flex gap-2">
            {guided && configureFirst && <SkeletonBlock className="h-10 w-22 rounded-xl" />}
            <SkeletonBlock className="h-10 flex-1 rounded-xl" />
          </div>
          {guided && configureFirst && sourceCard}
          {!guided && (
            <div className="space-y-4 rounded-2xl bg-card p-4">
              <SkeletonBlock className="h-3.5 w-28" />
              <SkeletonRow />
              <SkeletonRow />
              <SkeletonBlock className="h-20 rounded-xl" />
            </div>
          )}
        </SetupSidebar>
      </SetupColumns>
    </PageContainer>
  );
}
