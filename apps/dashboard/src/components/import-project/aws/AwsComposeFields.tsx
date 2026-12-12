"use client";

import {
  AWS_FARGATE_CPUS,
  awsFargateMemoryOptions,
  recommendedAwsComposeTarget,
  type AwsComposeOverride,
} from "@repo/core";
import { useDeployment } from "@/context/DeploymentContext";
import type { ComposeServiceInfo } from "@/context/deployment/types";
import {
  awsComposeCanRunTask,
  awsComposePlacementLocked,
  importedFargateSize,
  updateAwsComposeService,
} from "@/context/deployment/aws/compose";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { HintPopover } from "@/components/ui/HintPopover";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/Switch";
import { awsComposeServiceOption } from "./AwsComposeSummary";

const dropdown = { variant: "filled" } as const;
const grid = "grid gap-3 @min-[27rem]:grid-cols-2";
const field = "block min-w-0 space-y-1.5 text-sm";

export function AwsComposeFields({
  service,
  value,
  recommended,
}: {
  service: ComposeServiceInfo;
  value: AwsComposeOverride;
  recommended?: AwsComposeOverride["target"];
}) {
  const { config, updateConfig } = useDeployment();
  const release = config.awsRelease;
  const plan = release?.compose;
  if (!plan || !release) return null;

  const placementLocked = awsComposePlacementLocked(config);
  const inferred = recommendedAwsComposeTarget(service.image);
  const modeLabel = inferred === "fargate" ? "Run mode" : "Service type";
  const targets: AwsComposeOverride["target"][] =
    inferred === "fargate" ? ["fargate"] : [inferred, "existing"];
  if (awsComposeCanRunTask(service)) targets.push("job", "schedule");
  const task = value.target === "fargate" || value.target === "job" || value.target === "schedule";
  const database = value.target === "postgres" || value.target === "mysql";
  const imported = importedFargateSize(service);
  const needsSize = imported === null && (value.cpu === undefined || value.memory === undefined);
  const cpu = value.cpu ?? 256;
  const memory = value.memory ?? 512;
  const save = (next: AwsComposeOverride) => {
    if (placementLocked && !task) return;
    updateConfig((current) => updateAwsComposeService(current, service.name, next));
  };
  const change = (edits: Partial<AwsComposeOverride>) => save({ ...value, ...edits });

  return (
    <fieldset aria-label={`AWS · ${service.name}`} className="@container min-w-0 space-y-4">
      <div className={grid}>
        <div
          className={`${field} ${value.target === "job" || value.target === "valkey" ? "col-span-full" : ""}`}
        >
          <span className="block">{modeLabel}</span>
          <CustomSelect
            {...dropdown}
            aria-label={`${modeLabel} for ${service.name}`}
            value={value.target}
            options={targets.map((target) => awsComposeServiceOption(target, value, recommended))}
            disabled={placementLocked}
            onChange={(target) =>
              save(
                target === "fargate" || target === "job" || target === "schedule"
                  ? {
                      target,
                      cpu: value.cpu ?? imported?.cpu,
                      memory: value.memory ?? imported?.memory,
                      efs: value.efs ?? (service.volumes.length ? true : undefined),
                      ...(target === "schedule" && { schedule: "" }),
                    }
                  : { target },
              )
            }
          />
        </div>
        {value.target === "fargate" && (
          <div className={field}>
            <div className="flex items-center gap-1.5">
              <span>Running copies</span>
              <HintPopover label="" ariaLabel={`About running copies for ${service.name}`}>
                Start with one. Add copies to serve more traffic or process work in parallel. Each
                copy has its own CPU, memory and cost.
              </HintPopover>
            </div>
            <Input
              aria-label={`Running copies for ${service.name}`}
              variant="filled"
              type="number"
              min={1}
              max={20}
              value={value.replicas ?? 1}
              onChange={(event) => change({ replicas: Number(event.target.value) })}
            />
          </div>
        )}
        {database && (
          <div className={field}>
            <div className="flex items-center gap-1.5">
              <span>Capacity</span>
              <HintPopover label="" ariaLabel={`Compare database capacity for ${service.name}`}>
                Start with a fixed size for small, steady workloads. Choose automatic scaling if
                demand varies and you want AWS to adjust database capacity as it changes.
              </HintPopover>
            </div>
            <CustomSelect
              {...dropdown}
              aria-label={`Capacity for ${service.name}`}
              disabled={placementLocked}
              value={value.databaseMode ?? "rds"}
              options={[
                { value: "rds", label: "Fixed size", description: "Amazon RDS · db.t4g.micro" },
                {
                  value: "aurora",
                  label: "Automatic scaling",
                  description: "Amazon Aurora Serverless v2",
                },
              ]}
              onChange={(databaseMode) => change({ databaseMode, storageGiB: undefined })}
            />
          </div>
        )}
        {value.target === "schedule" && (
          <label className={field}>
            <span>Schedule (UTC)</span>
            <Input
              variant="filled"
              dir="ltr"
              value={value.schedule ?? ""}
              placeholder="rate(1 hour)"
              onChange={(event) => change({ schedule: event.target.value })}
            />
          </label>
        )}
        {value.target === "existing" && (
          <label className={field}>
            <span>Endpoint hostname</span>
            <Input
              variant="filled"
              dir="ltr"
              autoComplete="off"
              disabled={placementLocked}
              placeholder="db.example.com"
              value={value.endpoint ?? ""}
              onChange={(event) => change({ endpoint: event.target.value.trim() })}
            />
          </label>
        )}
      </div>

      {value.target === "job" && (
        <p className="text-xs text-muted-foreground">
          This container must finish successfully before dependent services start.
        </p>
      )}
      {value.target === "schedule" && (
        <p className="text-xs text-muted-foreground">
          Use a rate or cron expression, such as <code>cron(0 3 * * ? *)</code> for 03:00 UTC daily.
        </p>
      )}
      {task && (
        <div className={grid}>
          <div className={field}>
            <div className="flex items-center gap-1.5">
              <span>CPU per {value.target === "fargate" ? "copy" : "run"}</span>
              <HintPopover label="" ariaLabel={`About container size for ${service.name}`}>
                {imported === null
                  ? "Your Compose limits exceed the available sizes. Choose a smaller size or deploy on a server."
                  : imported
                    ? "The starting size is the smallest combination that meets your Compose limits."
                    : "Start small and increase CPU for intensive work or memory if the container runs out."}{" "}
                Your CPU choice determines the available memory sizes.
              </HintPopover>
            </div>
            <CustomSelect
              {...dropdown}
              aria-label={`CPU for ${service.name}`}
              value={needsSize ? "" : String(cpu)}
              placeholder="Choose CPU"
              options={AWS_FARGATE_CPUS.map((units) => ({
                value: String(units),
                label: `${units / 1024} vCPU`,
              }))}
              onChange={(next) => {
                const sizes = awsFargateMemoryOptions(Number(next));
                change({ cpu: Number(next), memory: sizes.includes(memory) ? memory : sizes[0] });
              }}
            />
          </div>
          <div className={field}>
            <span>Memory per {value.target === "fargate" ? "copy" : "run"}</span>
            <CustomSelect
              {...dropdown}
              aria-label={`Memory for ${service.name}`}
              value={needsSize ? "" : String(memory)}
              placeholder="Choose CPU first"
              disabled={needsSize}
              options={awsFargateMemoryOptions(cpu).map((mib) => ({
                value: String(mib),
                label: mib < 1024 ? `${mib} MiB` : `${mib / 1024} GiB`,
              }))}
              onChange={(next) => change({ memory: Number(next) })}
            />
          </div>
        </div>
      )}
      {task && service.advanced?.resources && imported !== undefined && (
        <p className="text-xs text-muted-foreground">
          Compose limits ·{" "}
          {[
            service.advanced.resources.cpuCores && service.advanced.resources.cpuCores + " vCPU",
            service.advanced.resources.memoryMb && service.advanced.resources.memoryMb + " MiB",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {task && service.volumes.length > 0 && (
        <div className="flex items-center justify-between gap-3 border-t border-border/50 pt-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-sm font-medium">Shared file storage</span>
              <HintPopover
                label="Amazon EFS"
                ariaLabel={`About shared file storage for ${service.name}`}
              >
                Required for named volumes. Amazon EFS keeps files encrypted and lets containers
                that mount the same volume share its contents.
              </HintPopover>
            </div>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              Files persist across deployments.
              {!placementLocked && " Existing files aren’t copied."}
            </p>
            <p className="mt-1 font-mono text-xs [overflow-wrap:anywhere]">
              {service.volumes.join(", ")}
            </p>
          </div>
          <Switch
            checked={!!value.efs}
            disabled={placementLocked}
            ariaLabel={`Shared file storage for ${service.name}`}
            onChange={(efs) => change({ efs })}
          />
        </div>
      )}
      {database && value.databaseMode !== "aurora" && (
        <label className={field}>
          <span>Encrypted storage (GiB)</span>
          <Input
            type="number"
            variant="filled"
            disabled={placementLocked}
            min={20}
            max={1024}
            value={value.storageGiB ?? 20}
            onChange={(event) => change({ storageGiB: Number(event.target.value) })}
          />
        </label>
      )}
      {value.target === "existing" && (
        <p className="text-xs leading-5 text-muted-foreground">
          Use a hostname your app can reach from its AWS network. Set credentials in the app’s
          environment variables.
        </p>
      )}
      {(database || value.target === "valkey") && (
        <div className="space-y-1 text-xs leading-5 text-muted-foreground">
          {!placementLocked && (
            <p>
              {database ? "The database starts empty." : "The cache starts empty."} Existing data
              isn’t copied. Choose “Connect existing” to keep using your data.
            </p>
          )}
          {!database && <p>Your app must connect to the cache over TLS.</p>}
          <details>
            <DisclosureSummary>Connection details</DisclosureSummary>
            <p className="pt-1">
              Use <code>{service.name}</code> as the hostname in the app’s connection URL. OpenShip
              inserts the managed endpoint and credentials at runtime. AWS stores the generated
              password in Secrets Manager. The original image and volumes are unused.
              {database && (
                <>
                  {" "}
                  Initial names come from{" "}
                  {value.target === "mysql"
                    ? "MYSQL_DATABASE and MYSQL_USER"
                    : "POSTGRES_DB and POSTGRES_USER"}
                  .
                </>
              )}
            </p>
          </details>
        </div>
      )}
    </fieldset>
  );
}
