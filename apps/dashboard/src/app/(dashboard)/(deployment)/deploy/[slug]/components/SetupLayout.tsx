"use client";

import type { ReactNode } from "react";
import { useI18n } from "@/components/i18n-provider";
import { Tabs } from "@/components/ui/Tabs";

export type SetupView = "guided" | "full";

export function ProjectNameCard({ children, loading }: { children: ReactNode; loading?: boolean }) {
  const { t } = useI18n();
  const Label = loading ? "p" : "label";
  return (
    <div className="rounded-2xl bg-card p-5">
      <Label
        htmlFor={loading ? undefined : "deploy-project-name"}
        className="mb-2 block text-sm font-semibold text-foreground"
      >
        {t.deploy.page.projectNameLabel}
      </Label>
      {children}
      <p className="mt-1.5 text-xs text-muted-foreground">{t.deploy.page.projectNameHint}</p>
    </div>
  );
}

export function SourceCard({ children, hidden }: { children: ReactNode; hidden?: boolean }) {
  return (
    <div hidden={hidden} className="overflow-hidden rounded-xl border border-border/50 bg-card">
      <div aria-hidden="true" className="flex items-center gap-1.5 px-4 pt-3">
        <span className="size-2.5 rounded-full bg-foreground/15" />
        <span className="size-2.5 rounded-full bg-foreground/10" />
        <span className="size-2.5 rounded-full bg-foreground/[0.07]" />
      </div>
      <div className="p-4 pt-3">{children}</div>
    </div>
  );
}

export function SetupColumns({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 items-start gap-6 @min-[60rem]/setup:grid-cols-[minmax(0,1fr)_340px]">
      {children}
    </div>
  );
}

export function SetupSidebar({ children }: { children: ReactNode }) {
  return (
    <aside className="min-w-0 space-y-4 @min-[60rem]/setup:sticky @min-[60rem]/setup:top-6">{children}</aside>
  );
}

export function SetupViewSwitch({
  view,
  onChange,
  disabled,
}: {
  view: SetupView;
  onChange: (next: SetupView) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <fieldset disabled={disabled} className="min-w-0 rounded-2xl bg-card p-1">
      <Tabs<SetupView>
        variant="pills"
        size="sm"
        columns={2}
        centered
        value={view}
        onChange={onChange}
        ariaLabel={t.deploy.setup.title}
        tabs={[
          { key: "guided", label: t.deploy.setup.guided, icon: "list" },
          { key: "full", label: t.deploy.setup.full, icon: "sliders" },
        ]}
      />
    </fieldset>
  );
}
