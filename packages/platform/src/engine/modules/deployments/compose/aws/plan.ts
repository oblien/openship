import {
  AppError,
  awsComposeIssue,
  awsComposePublic,
  awsComposeRoutes,
  changedAwsRoutes,
  envForPhase,
  firstServicePort,
  parseComposeDurationNs,
  parseVolumeMount,
  recommendedAwsComposeTarget,
  safeReleasePath,
  shellSplitWords,
  type AwsComposePlan,
  type AwsComposeService,
} from "@repo/core";
import { repos, toComposeSpec, type Deployment, type Project } from "@repo/db";
import type { BuildLogger } from "@repo/adapters";
import type { DeploymentConfigSnapshot } from "../../build.service";
import { loadServiceDeployEnvironment } from "../required-env-preflight";
import { deploymentExternalSecrets } from "../../../external-secrets/runtime";
import { resolveComposeBuildArgs, resolveComposeImage } from "../build.service";
import { composeBuildDirectory, resolveComposeBuildContext } from "../path";
import { findActiveDeployment } from "../../../../lib/active-deployment";

const invalid = (message: string): never => {
  throw new AppError(message, 400, "MANAGED_RELEASE_CONFIGURATION");
};

function seconds(
  service: string,
  setting: string,
  duration: string | undefined,
  min: number,
  max: number,
) {
  if (duration == null) return;
  const nanos = parseComposeDurationNs(duration);
  const value = nanos === undefined ? NaN : nanos / 1e9;
  if (!Number.isInteger(value) || value < min || value > max)
    return invalid(
      service + " needs " + setting + " between " + min + " and " + max + " whole seconds for ECS.",
    );
  return value;
}
type ComposeInput = Pick<
  DeploymentConfigSnapshot,
  | "awsRelease"
  | "rootDirectory"
  | "composePath"
  | "composeServices"
  | "hostingDomains"
  | "hostingHostname"
>;
export function planAwsCompose(snapshot: ComposeInput): AwsComposePlan {
  const options = snapshot.awsRelease?.compose;
  if (!options?.confirmed)
    return invalid("Review the AWS Compose resources and estimated charges before deploying.");
  const issue = awsComposeIssue(options);
  if (issue) return invalid(issue);
  if (!awsComposePublic(options) && (snapshot.hostingDomains?.length || snapshot.hostingHostname))
    return invalid("Choose a public HTTP route before attaching custom domains.");
  const services: AwsComposeService[] = [];
  const visiting = new Set<string>();
  const enabled = (snapshot.composeServices ?? []).filter((s) => s.enabled !== false);
  const rows = new Map(enabled.map((s) => [s.name, s]));
  if (rows.size !== enabled.length || Object.keys(options.services).length !== rows.size)
    return invalid("The Compose services changed. Review their AWS destinations.");
  const visit = (name: string) => {
    if (services.some((s) => s.name === name)) return;
    if (visiting.has(name)) return invalid("Circular Compose dependency at " + name);
    visiting.add(name);
    const row = rows.get(name);
    const s = options.services[name];
    if (!row || !s || !Object.hasOwn(options.services, name) || row.kind === "monorepo")
      return invalid("Review the Compose destination for " + name);
    const adv = row.advanced;
    const target = s.target;
    const task = ["fargate", "job", "schedule"].includes(target);
    if (task && adv?.interpolatedTaskFields?.length)
      return invalid(
        name +
          " uses Compose interpolation in " +
          adv.interpolatedTaskFields.join(" and ") +
          ". Use $$ for runtime shell variables to keep credentials out of the ECS task definition.",
      );
    const recommended = recommendedAwsComposeTarget(row.image);
    if (target === "existing" && recommended === "fargate")
      return invalid("Choose an application or task destination for " + name);
    if (
      target !== "existing" &&
      !(["job", "schedule"].includes(target) && (row.command || row.commandArgv?.length)) &&
      (!task || recommended !== "fargate") &&
      target !== recommended
    )
      return invalid("Choose the matching managed database or an existing endpoint for " + name);
    if (!task && row.build)
      return invalid("A Dockerfile cannot be converted to a managed database.");
    if (!task && (row.command || row.commandArgv?.length || adv?.entrypoint?.length))
      return invalid(
        name +
          " has a custom database startup command. Remove it before switching to a managed database.",
      );
    if (
      adv?.entrypoint &&
      (!Array.isArray(adv.entrypoint) || !adv.entrypoint.every((arg) => typeof arg === "string"))
    )
      return invalid(name + " needs a list of entrypoint arguments.");
    if (task && adv?.stopSignal)
      return invalid(name + " needs its stop signal configured in the container image.");
    if (
      adv?.networkMode ||
      adv?.pidMode ||
      adv?.extraHosts ||
      adv?.gpus ||
      adv?.runtime ||
      adv?.shmSize ||
      adv?.files?.length ||
      adv?.build ||
      (adv?.alias && adv.alias !== name)
    )
      return invalid(
        name +
          " uses a host feature unavailable on AWS Fargate. Choose a Docker server or remove it.",
      );
    if (task && !row.build && !row.image && !adv?.imageTemplate)
      return invalid(name + " needs an image or Dockerfile build context.");
    if (row.dockerfile && !safeReleasePath(row.dockerfile))
      return invalid(name + " needs a Dockerfile inside its build context.");
    if (
      adv?.commandTemplate &&
      (adv.commandTemplate.unresolvedVariables.length ||
        Object.keys(adv.commandTemplate.sourceEnvironment ?? {}).length ||
        /(?<!\$)\$\{?[A-Za-z_]/.test(JSON.stringify(adv.commandTemplate.expression)))
    )
      return invalid(
        name +
          " needs runtime variable expansion in its container, not secrets in the ECS command.",
      );
    const dependsOn = row.dependsOn ?? [];
    for (const dep of dependsOn) {
      visit(dep);
      const dependency = options.services[dep]!;
      if (dependency.target === "schedule" || (target === "job" && dependency.target === "fargate"))
        return invalid(
          name + " depends on " + dep + " which is unavailable when this task starts.",
        );
      if (
        adv?.dependsOnConditions?.[dep] === "service_completed_successfully" &&
        dependency.target !== "job"
      )
        return invalid("Configure " + dep + " as a one-time job.");
    }
    const volumes: AwsComposeService["volumes"] = [];
    for (const raw of row.volumes ?? []) {
      const { source: volume, target: path, options: modes } = parseVolumeMount(raw);
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume) ||
        !path.startsWith("/") ||
        path.split("/").includes("..")
      )
        return invalid(
          name + " needs named volumes. Host paths and anonymous mounts cannot be transferred.",
        );
      // EFS mounts an access point directly. There is no Docker volume
      // initialization step for nocopy to suppress.
      if (
        modes.some((mode) => !["ro", "rw", "nocopy"].includes(mode)) ||
        new Set(modes).size !== modes.length ||
        (modes.includes("ro") && modes.includes("rw"))
      )
        return invalid(name + " has conflicting or unsupported options on volume " + volume + ".");
      if (!task) {
        if (
          !["/var/lib/postgresql/data", "/var/lib/postgresql", "/var/lib/mysql", "/data"].includes(
            path,
          )
        )
          return invalid(
            name + " uses a custom database mount. Migrate the data to an existing endpoint first.",
          );
        continue;
      }
      if (!s.efs) return invalid("Enable EFS for the persistent volumes of " + name);
      volumes.push({ name: volume, path, readOnly: modes.includes("ro") });
    }
    const ports = [
      ...new Set(
        [...(row.ports ?? []), ...(row.expose ?? [])].map((p) => {
          const port = firstServicePort([p]);
          if (!port || port > 65535 || p.endsWith("/udp"))
            return invalid(name + " needs individual TCP ports.");
          return port;
        }),
      ),
    ];
    const check = task ? adv?.healthcheck : undefined;
    const test = check?.disable ? undefined : check?.test;
    // The shared Compose parser unwraps CMD to argv and CMD-SHELL to a string.
    const healthCheck =
      typeof test === "string"
        ? ["CMD-SHELL", test]
        : Array.isArray(test)
          ? ["CMD", ...test]
          : undefined;
    if (
      test !== undefined &&
      (!healthCheck ||
        healthCheck.some((arg) => typeof arg !== "string") ||
        !healthCheck[1]?.trim())
    )
      return invalid(name + " needs a valid CMD or CMD-SHELL health check.");
    if (
      check?.retries !== undefined &&
      (!Number.isInteger(check.retries) || check.retries < 1 || check.retries > 10)
    )
      return invalid(name + " needs between 1 and 10 health check retries for ECS.");
    services.push({
      ...s,
      name,
      ports,
      volumes,
      dependsOn,
      storageGiB: s.storageGiB ?? 20,
      cpu: s.cpu ?? 256,
      memory: s.memory ?? 512,
      replicas: s.replicas ?? 1,
      secretKeys: [],
      rebuild: true,
      ...(task && {
        image: row.image,
        build: row.build
          ? resolveComposeBuildContext(composeBuildDirectory(snapshot), row.build) || "."
          : undefined,
        dockerfile: row.dockerfile,
        command: row.commandArgv ?? (row.command ? shellSplitWords(row.command) : undefined),
        entrypoint: adv?.entrypoint,
        healthCheck,
        healthInterval: seconds(name, "health check interval", check?.interval, 5, 300),
        healthStartPeriod: seconds(name, "health check start period", check?.startPeriod, 0, 300),
        healthTimeout: seconds(name, "health check timeout", check?.timeout, 2, 60),
        healthRetries: check?.retries,
        stopTimeout: seconds(name, "stop grace period", adv?.stopGracePeriod, 2, 120),
      }),
    });
    visiting.delete(name);
  };
  for (const name of rows.keys()) visit(name);
  return { services };
}

export async function awsComposeRequest(
  project: Project,
  dep: Deployment,
  snapshot: DeploymentConfigSnapshot,
  vars: Record<string, string>,
  logger: BuildLogger,
) {
  const compose = planAwsCompose(snapshot);
  const composeEnv: Record<string, Record<string, string>> = {};
  const saved = await repos.service.listByProject(project.id);
  const ids = snapshot.targetServiceIds;
  const selected = !dep.forceAll && ids?.length ? new Set(ids) : undefined;
  const refresh = new Set(dep.forceAll ? [] : snapshot.refreshServiceIds);
  const active = await findActiveDeployment(project);
  if (selected && active) {
    const live = (active.meta as DeploymentConfigSnapshot | null)?.awsRelease?.compose;
    if (changedAwsRoutes(awsComposeRoutes(snapshot.awsRelease?.compose), awsComposeRoutes(live)).size)
      return invalid("Deploy the full Compose project to apply public routing changes.");
  }
  compose.previousImages = (active?.meta as DeploymentConfigSnapshot | null)?.awsPublication
    ?.images;
  if (selected && [...selected].some((id) => !saved.some((row) => row.id === id && row.enabled)))
    return invalid("Choose active services from this project.");
  const secrets = await deploymentExternalSecrets(dep, true);
  for (const service of compose.services) {
    const row = saved.find((s) => s.name === service.name);
    const frozen = snapshot.composeServices!.find((s) => s.name === service.name)!;
    if (!row) return invalid("The Compose service " + service.name + " no longer exists.");
    const task = ["fargate", "schedule", "job"].includes(service.target);
    if (task) {
      service.selected = !selected || selected.has(row.id);
      service.rebuild = service.selected && !refresh.has(row.id);
      if (!service.selected) continue;
    }
    // Fresh imports include both preview values and raw environment expressions.
    // Resolve the same normalized source the server pipeline persists.
    const spec = toComposeSpec(frozen);
    const environment = async (phase: "build" | "runtime") => {
      const result = await loadServiceDeployEnvironment({
        phase,
        dep,
        projectId: project.id,
        logger,
        projectEnv: vars,
        frozenEnv: vars,
        service: { ...row, environment: spec.environment ?? null, advanced: spec.advanced ?? null },
        runtimeSecrets: phase === "runtime" ? secrets : undefined,
      });
      // Compose environment: belongs to the container. Required build
      // expressions are checked independently by resolveComposeBuildArgs.
      if (phase === "runtime" && result.missingRequired.length)
        return invalid(
          "Missing " +
            phase +
            " variables for " +
            service.name +
            " · " +
            result.missingRequired.map((x) => x.variable).join(", "),
        );
      return phase === "runtime" ? (secrets?.materialize(result.env) ?? result.env) : result.env;
    };
    const env = await environment("runtime");
    logger.protectSecrets(Object.values(env));
    if (service.target === "postgres" || service.target === "mysql") {
      const pg = service.target === "postgres";
      service.database =
        (pg ? env.POSTGRES_DB : env.MYSQL_DATABASE) ||
        (pg ? env.POSTGRES_USER : undefined) ||
        "openship";
      service.username = pg ? env.POSTGRES_USER || "openship" : env.MYSQL_USER || "openship";
      if (
        !/^[a-zA-Z][a-zA-Z0-9_]{0,15}$/.test(service.username) ||
        !/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(service.database)
      )
        return invalid("Choose a supported RDS database name and username for " + service.name);
    }
    if (!task) continue;
    composeEnv[service.name] = env;
    service.secretKeys = Object.keys(env);
    if (!service.rebuild) continue;
    if (service.build) {
      service.buildArgs = resolveComposeBuildArgs(
        frozen.buildArgs,
        frozen.buildArgs ? await environment("build") : {},
        frozen.advanced?.buildArgTemplateKeys,
      );
      logger.protectSecrets(Object.values(service.buildArgs ?? {}));
    } else {
      service.image = resolveComposeImage(
        frozen.image,
        frozen.advanced?.imageTemplate,
        envForPhase(vars, snapshot.envPhases, "build"),
      );
    }
  }
  return { compose, composeEnv };
}
