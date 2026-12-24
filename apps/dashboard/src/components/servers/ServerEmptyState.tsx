"use client";

import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { IllustratedEmptyState } from "@/components/ui/IllustratedEmptyState";

export function ServerEmptyState({
  onAdd,
  onAddThisMachine,
}: {
  onAdd: () => void;
  onAddThisMachine?: () => void;
}) {
  const { t } = useI18n();
  const copy = t.servers.list;
  return (
    <IllustratedEmptyState
      illustration="server-management"
      title={copy.emptyTitle}
      description={copy.emptyDescription}
    >
      <Button onClick={onAdd}>
        <Icon name="plus" aria-hidden="true" />
        {copy.addServer}
      </Button>
      {onAddThisMachine && (
        <Button variant="secondary" onClick={onAddThisMachine}>
          <Icon name="hard-drive" aria-hidden="true" />
          {copy.addThisMachine}
        </Button>
      )}
      <Button asChild variant="ghost" size="sm">
        <a
          href="https://openship.io/docs/guides/custom-servers"
          target="_blank"
          rel="noopener noreferrer"
        >
          {copy.seeDocs}
          <Icon name="external-link" aria-hidden="true" />
        </a>
      </Button>
    </IllustratedEmptyState>
  );
}
