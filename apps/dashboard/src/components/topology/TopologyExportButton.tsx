"use client";

import { useState, type RefObject } from "react";
import { reportCaughtError } from "@repo/core/diagnostics";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { useToast } from "@/context/ToastContext";
import { downloadDiagram } from "./export-diagram";

export function TopologyExportButton({
  workspaceRef,
  name,
  disabled,
}: {
  workspaceRef: RefObject<HTMLElement | null>;
  name: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const [exporting, setExporting] = useState(false);
  const label = `${t.scale.exportTopology} (PNG)`;

  async function save() {
    const viewport = workspaceRef.current?.querySelector<HTMLElement>(".react-flow__viewport");
    if (!viewport) return showToast(t.dataTransfer.exportFailed, "error");
    setExporting(true);
    try {
      await downloadDiagram(viewport, name);
    } catch (error) {
      reportCaughtError(error, "dashboard/components/topology/TopologyExportButton");
      showToast(t.dataTransfer.exportFailed, "error");
    } finally {
      setExporting(false);
    }
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="shrink-0"
      title={label}
      aria-label={label}
      aria-busy={exporting}
      disabled={disabled || exporting}
      onClick={save}
    >
      <Icon
        name={exporting ? "spinner" : "download"}
        className={exporting ? "motion-safe:animate-spin" : ""}
      />
    </Button>
  );
}
