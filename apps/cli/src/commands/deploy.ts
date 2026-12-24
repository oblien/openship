import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { exitCommand, rethrowCommandExit } from "../lib/command-exit";
/**
 * `openship deploy` — deploy the current project.
 *
 * Two paths:
 *   - Git repo  → POST /api/deployments (git-source build of the linked project).
 *   - [path], --folder (or --name outside Git) → stage local source through
 *                 the shared SDK source workflow, without a Git connection.
 *
 * The git path's controller accepts an allowlist body ({ projectId, branch,
 * commitSha, environment, serverId, forceAll, serviceIds, smartRoute, refresh }) and
 * responds 202 with { data: { deployment_id, project_id } }; --watch attaches
 * to the GET /:id/stream SSE path.
 */
import { Command } from "commander";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import ora from "ora";
import { getShipClient, assertLinkedProjectConnection, ApiError } from "../lib/ship-client";
import type { CreateDeploymentInput, CreateDeploymentResult } from "@repo/sdk/client";
import { readProjectLink } from "../lib/project-link";
import { streamDeploymentLogs } from "../lib/deploy-stream";
import { isJsonMode, printJson, err, info } from "../lib/output";
import { parseDeploymentEnvironment, timeoutMilliseconds } from "../lib/command-input";

/** Read a value from git, or undefined when not in a repo / git missing. */
function git(args: string[]): string | undefined {
  try {
    return (
      execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim() || undefined
    );
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "cli/commands/deploy");
    return undefined;
  }
}

/** When the Compose review gate refuses a deploy, show what changed and how to accept it. */
function composeReviewDetails(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== "COMPOSE_REVIEW_REQUIRED")
    return null;
  const changes = (error.details as Record<string, unknown> | undefined)
    ?.composeChanges as
    | { added?: string[]; changed?: string[]; removed?: string[] }
    | undefined;
  const lists: Array<[string, string[] | undefined]> = [
    ["added", changes?.added],
    ["changed", changes?.changed],
    ["removed", changes?.removed],
  ];
  const lines = lists
    .filter(([, names]) => names && names.length > 0)
    .map(([label, names]) => `  ${label}: ${(names as string[]).join(", ")}`);
  if (lines.length === 0) return null;
  return [
    "Compose changes pending review:",
    ...lines,
    "Re-run with --accept-compose-changes to deploy the current Compose source.",
  ].join("\n");
}

export const deployCommand = new Command("deploy")
  .description("Deploy a project or upload local source without a Git connection")
  .argument("[path]", "Upload this source directory (defaults to the current directory with --folder)")
  .option("--project <id>", "Project ID (defaults to the linked project in .openship/project.json)")
  .option("--branch <name>", "Git branch to deploy (defaults to the current branch)")
  .option("--commit <sha>", "Specific commit SHA (defaults to the latest commit on the branch)")
  .option("--env <environment>", "Variable set: production | preview (defaults to the link, then production; project ID selects the runtime)")
  .option("--force-all", "Rebuild every enabled service (skip smart per-service routing)")
  .option("--service-ids <ids>", "Comma-separated service IDs to deploy (smart routing)")
  .option("--smart-route", "Rebuild only services changed since the active deploy")
  .option("--refresh", "Re-apply current env to the active deploy (no git pull, no rebuild)")
  .option("--accept-compose-changes", "Accept the current Compose source as reviewed for this deploy")
  .option("--artifact <file>", "Upload a prebuilt application ZIP to self-hosted Docker")
  .option("--entry <path>", "Select an entry point inside --artifact when multiple apps are present")
  .option("--folder", "Upload the current folder as source (also works inside a Git repository)")
  .option(
    "--name <name>",
    "Project name for a folder or artifact upload",
  )
  .option("--server <id>", "Registered server ID (see `openship server list`)")
  .option("--watch", "Stream the deployment logs until it finishes")
  .option("--timeout <ms>", "Maximum watch duration; timing out leaves the deployment running", timeoutMilliseconds, 600_000)
  .action(async (path: string | undefined, opts) => {
    const sourceDirectory = resolve(path ?? process.cwd());
    // An explicit project selects its own target, without inheriting a different
    // project's branch, environment or connection from the working directory.
    const link = opts.project ? null : readProjectLink(sourceDirectory);
    assertLinkedProjectConnection(link);
    const env = parseDeploymentEnvironment(opts.env ?? link?.defaults?.environment ?? "production");

    // Never turn a redeploy from the wrong directory into an implicit upload.
    // --name remains an opt-in for existing folder-deploy scripts outside Git.
    const inGitRepo = git(["rev-parse", "--is-inside-work-tree"]) === "true";
    // --service-ids scopes BOTH a git redeploy and a folder redeploy (so a
    // backend-only change doesn't recreate stateful services), so it is NOT
    // git-only; commit/smart-route/refresh genuinely need git history.
    const gitOnlyFlags =
      opts.branch ||
      opts.commit ||
      opts.smartRoute ||
      opts.refresh ||
      opts.acceptComposeChanges;
    if ((opts.folder || path !== undefined) && gitOnlyFlags) {
      err(
        "A source path or --folder cannot be combined with --branch, --commit, --smart-route, --refresh, or --accept-compose-changes.",
      );
      exitCommand(1);
    }
    if (
      (opts.entry !== undefined && (!opts.entry.trim() || !opts.artifact)) ||
      (opts.artifact !== undefined && (!opts.artifact.trim() || path !== undefined || opts.folder ||
        gitOnlyFlags || opts.serviceIds || opts.forceAll))
    ) {
      err("Use --artifact <file> with optional --entry <path> and no source path, folder, service or Git flags.");
      exitCommand(1);
    }
    const folderUpload = opts.artifact || path !== undefined || opts.folder || (!inGitRepo && !gitOnlyFlags && opts.name);
    const targetProjectId: string | undefined = opts.project || link?.projectId;
    if (!inGitRepo && !gitOnlyFlags && !folderUpload && !targetProjectId) {
      err(
        "No linked project in this directory. Pass --project <id> to redeploy a project. " +
          "To upload this directory, pass --folder or --name <name>.",
      );
      exitCommand(1);
    }
    const serviceIds: string[] | undefined = opts.serviceIds
      ? opts.serviceIds
          .split(",")
          .map((s: string) => s.trim())
          .filter(Boolean)
      : undefined;

    let deploymentId: string | undefined;
    let payload: Record<string, unknown> | undefined;

    if (folderUpload) {
      const spinner = isJsonMode() ? null : ora("Deploying source").start();
      try {
        const result = await getShipClient().deploy({
          source: opts.artifact
            ? { type: "artifact", path: resolve(opts.artifact), entry: opts.entry }
            : { type: "directory", path: sourceDirectory },
          name: opts.name,
          projectId: opts.project || link?.projectId,
          environment: env,
          serverId: opts.server,
          serviceIds,
          onStep: (m) => {
            if (spinner) spinner.text = m;
          },
        });
        deploymentId = result.deployment_id;
        payload = {
          success: true,
          deployment_id: result.deployment_id,
          project_id: result.project_id,
          ...(result.artifact && { artifact: result.artifact }),
          ...(result.configDiagnostics && { configDiagnostics: result.configDiagnostics }),
        };
        spinner?.succeed(deploymentId ? `Deployment queued: ${deploymentId}` : "Deployment queued");
        if (result.artifact && !isJsonMode())
          info(result.artifact.entry + " (" + result.artifact.runtime + ")");
        // AFTER the spinner resolves, or these lines land mid-spinner-frame. The
        // deploy already went ahead on whatever parsed (#641) — this only says
        // which parts of openship.json didn't apply. The server strips control
        // characters from these strings, so they cannot repaint the line.
        if (result.configDiagnostics?.wholeFile) {
          err("  ✗ openship.json was ignored entirely — deployed with detected settings:");
        }
        for (const e of result.configDiagnostics?.errors ?? []) err(`    • ${e}`);
        for (const w of result.configDiagnostics?.warnings ?? []) info(`    ⚠ ${w}`);
      } catch (e) {
      rethrowCommandExit(e);
        spinner?.fail("Source deploy failed");
        err(e instanceof ApiError ? e.message : String(e));
        exitCommand(1);
      }
    } else {
      const projectId: string | undefined = opts.project || link?.projectId;
      if (!projectId) {
        err("No project specified. Pass --project <id> or run `openship init` to link one.");
        exitCommand(1);
      }

      const branch: string | undefined =
        opts.branch || link?.branch || git(["rev-parse", "--abbrev-ref", "HEAD"]);

      const body: CreateDeploymentInput = {
        projectId,
        branch,
        commitSha: opts.commit || undefined,
        environment: env,
        serverId: opts.server || undefined,
        forceAll: opts.forceAll || undefined,
        serviceIds,
        smartRoute: opts.smartRoute || undefined,
        refresh: opts.refresh || undefined,
        acceptComposeChanges: opts.acceptComposeChanges || undefined,
      };

      const spinner = isJsonMode() ? null : ora("Triggering deployment").start();
      let result: CreateDeploymentResult;
      try {
        result = await getShipClient().deployments.create(body);
      } catch (e) {
      rethrowCommandExit(e);
        spinner?.fail("Deployment failed to start");
        err(e instanceof ApiError ? e.message : String(e));
        const details = composeReviewDetails(e);
        if (details) err(details);
        exitCommand(1);
      }

      deploymentId = result.deployment_id;
      payload = { ...result };
      spinner?.succeed(deploymentId ? `Deployment queued: ${deploymentId}` : "Deployment queued");
    }

    if (isJsonMode() && !opts.watch) {
      printJson(payload ?? {});
      return;
    }

    if (!deploymentId) {
      info("No deployment id returned; nothing to watch.");
      return;
    }

    if (!opts.watch) {
      info(`Follow with: openship logs ${deploymentId} --follow`);
      return;
    }

    const result = await streamDeploymentLogs(deploymentId, opts.timeout);
    if (result.success === false || result.status === "cancelled") exitCommand(1);
  });
