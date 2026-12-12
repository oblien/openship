"use client";

import { useCallback, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { useI18n } from "@/components/i18n-provider";
import { EnvironmentEditorModal } from "@/components/import-project/EnvironmentEditorModal";
import { AwsComposeServiceIcon } from "@/components/import-project/aws/AwsComposeSummary";
import { ProjectEnvironmentPanel } from "@/components/project-settings/ProjectEnvironmentPanel";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { useServiceEnvironmentApply } from "@/hooks/useServiceEnvironmentApply";
import { ServiceEnvironmentPanel } from "./services/ServiceEnvironmentPanel";
import { hasTaskEnvironment } from "@/context/deployment/aws/compose";

type Props = { projectId: string; isOpen: boolean; onClose: () => void };

export function EnvVarsEditor({ isOpen, ...props }: Props) {
  return isOpen ? <EnvironmentDialog key={props.projectId} {...props} /> : null;
}

function EnvironmentDialog({ projectId, onClose }: Omit<Props, "isOpen">) {
  const { t } = useI18n();
  const { projectData, servicesData, refreshServices } = useProjectSettings();
  const [scope, setScope] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState<"close" | "reset" | null>(null);
  const [revision, setRevision] = useState(0);
  const trackEdits = useCallback((changed: boolean) => {
    setDirty(changed);
    if (!changed) setDiscard(null);
  }, []);
  function discardEdits() {
    if (discard === "close") return onClose();
    if (!discard) return setDiscard("reset");
    trackEdits(false);
    setRevision((current) => current + 1);
  }
  const managed = projectData.awsRelease?.kind === "compose";
  const plan = managed ? projectData.awsRelease?.compose : undefined;
  const rows = servicesData.services.filter((row) => {
    if (row.applicationMode === "project") return false;
    const choice = plan?.services[row.name];
    return !managed || (!!choice && hasTaskEnvironment(choice));
  });
  const selected = rows.find((service) => service.id === scope);
  const runtime = useServiceEnvironmentApply(
    projectId,
    async () => {
      await refreshServices();
    },
    projectData.workspaceId,
  );
  const applying = runtime.applyingServiceId !== null;
  const locked = applying || busy;
  const options = [
    { value: "", label: "Shared variables", icon: <Icon name="layers" className="size-4" /> },
    ...rows.map((row) => {
      const choice = plan?.services[row.name];
      return {
        value: row.id,
        label: row.name,
        icon: choice ? (
          <AwsComposeServiceIcon service={choice} />
        ) : (
          <Icon name="docker" className="size-4" />
        ),
      };
    }),
  ];

  return (
    <EnvironmentEditorModal
      isOpen
      pendingText={locked}
      onClose={() => {
        if (!locked) dirty ? setDiscard("close") : onClose();
      }}
      closeLabel={t.projectSettings.envVars.close}
      title={t.importProject.environmentVariables.title}
      subtitle={
        selected
          ? `Overrides for ${selected.name}`
          : rows.length
            ? "Available to all services in this project"
            : projectData.name
      }
      headerExtra={
        <>
          {rows.length > 0 && (
            <div className="mt-4">
              <CustomSelect
                aria-label="Environment scope"
                variant="filled"
                value={scope}
                options={options}
                searchable={rows.length > 6}
                disabled={locked || dirty}
                onChange={setScope}
              />
            </div>
          )}
          {dirty && (
            <div
              role="status"
              className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
            >
              {discard
                ? "Discard unsaved changes?"
                : "Save or discard your changes before switching."}
              <div className="flex gap-2">
                {discard && (
                  <Button size="sm" variant="ghost" onClick={() => setDiscard(null)}>
                    Keep editing
                  </Button>
                )}
                <Button size="sm" variant="secondary" disabled={locked} onClick={discardEdits}>
                  {discard === "close"
                    ? "Discard and close"
                    : discard
                      ? "Discard changes"
                      : "Discard"}
                </Button>
              </div>
            </div>
          )}
        </>
      }
    >
      {scope === "" ? (
        <ProjectEnvironmentPanel
          key={revision}
          embedded
          onBusyChange={setBusy}
          onDirtyChange={trackEdits}
        />
      ) : selected ? (
        <ServiceEnvironmentPanel
          key={selected.id + ":" + revision}
          projectId={projectId}
          service={selected}
          embedded
          managed={managed}
          applying={applying}
          operationBusy={applying}
          onBusyChange={setBusy}
          onDirtyChange={trackEdits}
          onApply={managed ? undefined : () => runtime.apply(selected)}
        />
      ) : (
        <p className="p-5 text-sm text-muted-foreground" role="alert">
          This service is no longer available.
        </p>
      )}
    </EnvironmentEditorModal>
  );
}
