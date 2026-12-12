import type { ReactNode } from "react";
import type { FeatureIllustrationName } from "@repo/ui/illustrations";

import { IllustratedEmptyState } from "@/components/ui/IllustratedEmptyState";

const illustrations = {
  workflow: "actions-ci",
  runner: "runner-destinations",
  history: "audit-log",
} satisfies Record<string, FeatureIllustrationName>;

export function ActionsEmptyState({
  kind = "workflow",
  title,
  description,
  compact = false,
  children,
}: {
  kind?: "workflow" | "runner" | "history";
  title: string;
  description: string;
  compact?: boolean;
  children?: ReactNode;
}) {
  return (
    <IllustratedEmptyState
      illustration={illustrations[kind]}
      title={title}
      description={description}
      compact={compact}
    >
      {children}
    </IllustratedEmptyState>
  );
}
