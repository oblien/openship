"use client";

import { useEffect, useState } from "react";
import { ENVIRONMENTS, secretStoreGrants } from "@repo/core";
import { projectsApi } from "@/lib/api/projects";
import { getApiErrorMessage } from "@/lib/api/client";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";

export function SecretStoreGrants({
  value,
  onChange,
  disabled,
  id,
}: {
  value: string;
  onChange(value: string): void;
  disabled: boolean;
  id: string;
}) {
  const { t } = useI18n();
  const copy = t.projectSettings.externalSecrets;
  const [projects, setProjects] = useState<{ value: string; label: string }[]>([]);
  const [project, setProject] = useState("");
  const [environment, setEnvironment] = useState("production");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    projectsApi
      .getHome()
      .then((result) => {
        if (active) setProjects(result.projects.map((p) => ({ value: p.id, label: p.name })));
      })
      .catch((e) => {
        if (active) setError(getApiErrorMessage(e, copy.failed));
      });
    return () => {
      active = false;
    };
  }, [copy.failed]);
  const grants = secretStoreGrants(value);
  const candidate = project + "/" + environment;
  return (
    <div className="space-y-2">
      {grants.map((grant) => {
        const [id, env] = grant.split("/");
        return (
          <div
            key={grant}
            className="flex items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-1"
          >
            <span className="truncate text-sm">
              {projects.find((p) => p.value === id)?.label ?? id} · {env}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => onChange(grants.filter((g) => g !== grant).join(","))}
            >
              {copy.removeAccess}
            </Button>
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <CustomSelect
          id={id}
          variant="filled"
          disabled={disabled}
          value={project}
          options={projects}
          onChange={setProject}
          placeholder={copy.project}
        />
        <CustomSelect
          variant="filled"
          disabled={disabled}
          value={environment}
          options={ENVIRONMENTS.map((v) => ({ value: v, label: v }))}
          onChange={setEnvironment}
        />
        <Button
          variant="outline"
          size="sm"
          type="button"
          disabled={disabled || !project || grants.includes(candidate)}
          onClick={() => onChange([...grants, candidate].join(","))}
        >
          {copy.addAccess}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
