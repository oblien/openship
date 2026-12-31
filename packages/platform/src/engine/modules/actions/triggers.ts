import { createHash } from "node:crypto";
import { githubActionActor } from "./run-access";
import { parseCron } from "../../lib/cron";
import { githubActionRunId, repos, type ActionWorkflow } from "@repo/db";
import {
  DEFAULT_GIT_PROVIDER,
  ValidationError,
  isFullCommitSha,
  requestsOpenshipRunner,
  safeErrorMessage,
} from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import { nativeJobsEnabled } from "../../native/execution-policy";
import { resolveExecutionAuthority } from "../../lib/execution-authority";
import { webhookRepository } from "../github/webhook-repository";
import { githubFetch } from "../github/github.auth";
import { getFileContent } from "../github/github.service";
import { GitHubApiError } from "../github/github.error";
import { triggerActionWorkflow, rerunActionWorkflow } from "./action.service";
import { parseActionWorkflow, record } from "./workflow";
import { matchesActionFilters } from "./trigger-pattern";
import { ActionWebhookInbox } from "./webhook-inbox";
import { actionPullRequest, resolvePullRequestRevision, type ActionPullRequest } from "./pull-request-revision";

// Job events have a run ID but no workflow ID. A previous attempt identifies
// the same workflow when a rerun queues before its new attempt is mirrored.
function queuedJobOwner(event: Record<string, unknown>) {
  if (event.action !== "queued") return;
  const { labels, run_id: id, run_attempt: attempt } = record(event.workflow_job);
  if (!Number.isSafeInteger(id) || !Array.isArray(labels) || !labels.every((label) => typeof label === "string")) return;
  if (!requestsOpenshipRunner(labels)) return;
  const number = typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt > 1 ? attempt : 1;
  const owners = new Map<string, string | undefined>();
  return async (org: string) => {
    if (!owners.has(org)) {
      const lookup = (n: number) => repos.actions.run(org, githubActionRunId(org, String(id), n));
      const run = (await lookup(number)) ?? (number > 1 ? await lookup(1) : undefined);
      owners.set(org, run?.workflowId);
    }
    return owners.get(org);
  };
}

async function recordTriggerFailure(workflow: ActionWorkflow, error: unknown) {
  await repos.actions.workflowError(workflow.organizationId, workflow.id, safeErrorMessage(error));
}

function actionWebhook(eventName: string, value: unknown, delivery: string) {
  if (
    !nativeJobsEnabled() ||
    !delivery ||
    !["push", "pull_request", "check_run", "workflow_run", "workflow_job"].includes(eventName)
  )
    return;
  const event = record(value);
  const installationId = record(event.installation).id;
  const ref = webhookRepository(event);
  if (!ref || typeof installationId !== "number" || !Number.isSafeInteger(installationId)) return;
  return { event, installationId, ref };
}

async function matchesInstallation(org: string, owner: string, installationId: number) {
  const installation = await repos.gitInstallation.findByOrgAndOwner(org, owner);
  return installation?.installationId === installationId;
}

/** Called only after the delivering GitHub App signature has been verified. */
export async function enqueueActionWebhook(
  eventName: string,
  value: unknown,
  delivery: string,
  organizationIds?: readonly string[],
): Promise<void> {
  const payload = actionWebhook(eventName, value, delivery);
  if (!payload) return;
  const { event, installationId, ref } = payload;
  if (Buffer.byteLength(JSON.stringify(event)) > 2 * 1024 * 1024)
    throw new ValidationError("Actions webhook payload exceeds 2 MiB");
  const jobOwner = eventName === "workflow_job" ? queuedJobOwner(event) : undefined;
  if (eventName === "workflow_job" && !jobOwner) return;
  const owner = ref.namespace;
  for (const workflow of await repos.actions.matchingWorkflows(ref, organizationIds)) {
    if (!(await matchesInstallation(workflow.organizationId, owner, installationId))) continue;
    // GitHub owns these runs and the reconciler polls them independently. A
    // webhook only needs to request an earlier poll; persisting its full body
    // once per imported workflow turns busy repositories into an unbounded
    // duplicate inbox. workflow_run identifies the exact workflow to refresh.
    if (workflow.controller === "github") {
      if (eventName === "workflow_run") {
        const workflowId = record(event.workflow_run).workflow_id;
        if (String(workflowId) === workflow.githubWorkflowId)
          await repos.actions.requestGitHubSync(workflow.organizationId, workflow.id);
      } else if (jobOwner && (await jobOwner(workflow.organizationId)) === workflow.id) {
        await repos.actions.requestGitHubSync(workflow.organizationId, workflow.id);
      }
      continue;
    }
    if (eventName === "workflow_run" || eventName === "workflow_job") continue;
    await repos.actions.enqueueDelivery({
      organizationId: workflow.organizationId,
      workflowId: workflow.id,
      eventName,
      deliveryId: delivery,
      payload: event,
    });
  }
}

export const actionWebhookInbox = new ActionWebhookInbox({
  repo: repos.actions,
  dispatch: (item) => dispatchActionWebhook(item.eventName, item.payload, item.deliveryId, item),
  reportError: (error, item) =>
    diagnostics.warn("actions/webhook", "Workflow delivery failed", error, {
      workflowId: item.workflowId,
      delivery: item.deliveryId,
    }),
});

/** Rechecks the current installation and delegation, including after restart. */
export async function dispatchActionWebhook(
  eventName: string,
  value: unknown,
  delivery: string,
  target: { organizationId: string; workflowId: string },
): Promise<void> {
  const payload = actionWebhook(eventName, value, delivery);
  if (!payload) return;
  const { event, installationId, ref: repositoryRef } = payload;
  const repository = record(event.repository);
  const { namespace: owner, name: repo } = repositoryRef;
  for (const workflow of await repos.actions.matchingWorkflows(repositoryRef, [target.organizationId])) {
    if (workflow.id !== target.workflowId)
      continue;
    if (!(await matchesInstallation(workflow.organizationId, owner, installationId))) continue;
    try {
      const ctx = await resolveExecutionAuthority(
        workflow.authority,
        `actions-webhook:${workflow.id}`,
      );
      if (workflow.controller === "github") {
        await repos.actions.requestGitHubSync(workflow.organizationId, workflow.id);
        continue;
      }
      if (eventName === "workflow_run" || eventName === "workflow_job") continue;
      if (eventName === "check_run") {
        const check = record(event.check_run);
        if (event.action !== "rerequested" || !Number.isSafeInteger(check.id)) continue;
        const job = await repos.actions.jobByCheck(workflow.organizationId, String(check.id));
        if (!job) continue;
        const run = await repos.actions.run(workflow.organizationId, job.runId);
        if (run?.workflowId === workflow.id)
          await rerunActionWorkflow(
            ctx,
            run.id,
            `github-${delivery}`,
            githubActionActor(record(event.sender) as { id?: number; login: string }),
          );
        continue;
      }
      let ref: string;
      let revision: string;
      let workflowRevision: string | undefined;
      let pullRequest: ActionPullRequest | undefined;
      let untrusted = false;
      if (eventName === "push") {
        if (
          event.deleted ||
          typeof event.ref !== "string" ||
          typeof event.after !== "string" ||
          !isFullCommitSha(event.after)
        )
          continue;
        ref = event.ref;
        revision = event.after as string;
      } else {
        pullRequest = actionPullRequest(event, owner, repo);
        // Source and filters use the trusted event base. Resolve the execution
        // merge only after confirming that this workflow subscribes to the event.
        revision = pullRequest.head.sha;
        workflowRevision = pullRequest.base.sha;
        ref = `refs/pull/${pullRequest.number}/merge`;
        untrusted = pullRequest.head.repo.id !== pullRequest.repository.id;
        if (untrusted && !workflow.allowForks) continue;
      }
      let source = workflow.source;
      if (source == null) {
        try {
          source = (
            await getFileContent(ctx, owner, repo, workflow.path, {
              branch: workflowRevision ?? revision,
            })
          ).content;
        } catch (error) {
          if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
          // Only an absent file is a no-op. Repository and revision access must still work.
          await githubFetch({
            ctx,
            owner,
            repo,
            url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${workflowRevision ?? revision}`,
          });
          await repos.actions.workflowError(workflow.organizationId, workflow.id, null);
          continue;
        }
      }
      const plan = await parseActionWorkflow(source, workflow.path);
      if (
        !workflow.source &&
        eventName === "push" &&
        ref === `refs/heads/${repository.default_branch}`
      )
        await repos.actions.refreshDefinition(
          workflow.organizationId,
          workflow.id,
          plan,
          workflow.updatedAt,
        );
      if (!(eventName in plan.triggers)) continue;
      const filter = record(plan.triggers[eventName]);
      if (
        eventName === "pull_request" &&
        !(
          Array.isArray(filter.types) ? filter.types : ["opened", "synchronize", "reopened"]
        ).includes(String(event.action))
      )
        continue;
      const pr = record(event.pull_request);
      const branch =
        eventName === "pull_request"
          ? String(record(pr.base).ref)
          : ref.replace(/^refs\/(heads|tags)\//, "");
      const kind = ref.startsWith("refs/tags/") ? "tags" : "branches";
      const opposite = kind === "tags" ? "branches" : "tags";
      if (
        eventName === "push" &&
        filter[kind] === undefined &&
        filter[`${kind}-ignore`] === undefined &&
        (filter[opposite] !== undefined || filter[`${opposite}-ignore`] !== undefined)
      )
        continue;
      if (
        !matchesActionFilters(filter[kind], [branch]) ||
        !matchesActionFilters(filter[`${kind}-ignore`], [branch], true)
      )
        continue;
      if (
        !ref.startsWith("refs/tags/") &&
        (filter.paths !== undefined || filter["paths-ignore"] !== undefined)
      ) {
        let files: string[] = [];
        let complete = true;
        const baseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
        if (eventName === "pull_request") {
          for (let page = 1; page <= 30; page++) {
            const batch = await githubFetch<Array<{ filename: string }>>({
              ctx,
              owner,
              repo,
              url: `${baseUrl}/pulls/${event.number}/files?per_page=100&page=${page}`,
            });
            files.push(...batch.map((file) => file.filename));
            if (batch.length < 100) break;
            if (page === 30) complete = false;
          }
        } else if (
          typeof event.before === "string" &&
          isFullCommitSha(event.before) &&
          !/^0+$/.test(event.before)
        ) {
          const compare = await githubFetch<{
            files?: Array<{ filename: string }>;
            total_commits: number;
          }>({ ctx, owner, repo, url: `${baseUrl}/compare/${event.before}...${revision}` });
          files = (compare.files ?? []).map((file) => file.filename);
          complete = files.length < 300 && compare.total_commits <= 1000;
        } else complete = false;
        // A truncated diff must not silently suppress a required workflow.
        if (
          complete &&
          (!matchesActionFilters(filter.paths, files) ||
            !matchesActionFilters(filter["paths-ignore"], files, true))
        )
          continue;
      }
      if (pullRequest)
        ({ ref, revision } = await resolvePullRequestRevision(ctx, owner, repo, pullRequest, event.action));
      await triggerActionWorkflow(ctx, workflow, {
        eventName: eventName === "push" ? "push" : "pull_request",
        key: delivery,
        ref,
        revision,
        workflowRevision,
        event,
        untrusted,
        actor: String(record(event.sender).login ?? DEFAULT_GIT_PROVIDER),
      });
      await repos.actions.workflowError(workflow.organizationId, workflow.id, null);
    } catch (error) {
      await recordTriggerFailure(workflow, error);
      diagnostics.warn("actions/webhook", "Workflow trigger failed", error, {
        workflowId: workflow.id,
        delivery,
      });
      throw error;
    }
  }
}

export async function dispatchActionSchedules(now = new Date()): Promise<void> {
  if (!nativeJobsEnabled()) return;
  for (const workflow of await repos.actions.matchingWorkflows()) {
    if (workflow.controller === "github") continue;
    const schedule = workflow.definition.triggers.schedule;
    if (!Array.isArray(schedule)) continue;
    for (const entry of schedule) {
      const cron = record(entry).cron;
      if (typeof cron !== "string") continue;
      try {
        const interval = parseCron(cron, {
          currentDate: new Date(now.getTime() + 1),
          tz: "UTC",
        });
        const due = interval.prev().toDate();
        if (due < workflow.createdAt || now.getTime() - due.getTime() > 60_000) continue;
        const ctx = await resolveExecutionAuthority(
          workflow.authority,
          `actions-schedule:${workflow.id}`,
        );
        const key = createHash("sha256").update(`${cron}:${due.toISOString()}`).digest("hex");
        await triggerActionWorkflow(ctx, workflow, {
          eventName: "schedule",
          key,
          event: { schedule: cron },
        });
        await repos.actions.workflowError(workflow.organizationId, workflow.id, null);
      } catch (error) {
        await recordTriggerFailure(workflow, error);
        diagnostics.warn("actions/schedule", "Workflow schedule failed", error, {
          workflowId: workflow.id,
        });
      }
    }
  }
}
