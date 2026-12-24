import {
  DescribeStackEventsCommand,
  type CloudFormationClient,
  type Stack,
} from "@aws-sdk/client-cloudformation";

export type StackWaitReporter = (seconds: number, resourceType?: string) => Promise<void>;

/** Observe the operation on an ownership-checked stack. Resource properties can contain secrets. */
export function stackProgress(
  client: CloudFormationClient,
  region: string,
  log: (message: string) => void,
  operation = "publishing this release",
  onWaiting?: StackWaitReporter,
) {
  const seen = new Set<string>();
  const distributions = new Set<string>();
  const started = Date.now();
  let lastActivity = started;
  let lastReport = started;
  let resourceType: string | undefined;
  let nextRead = 0;
  let previousStatus: string | undefined;
  let linked = false;
  let denied = false;
  let failedResource: string | undefined;
  let operationToken: string | undefined;

  return async (stack: Stack, signal: AbortSignal, requestToken?: string) => {
    if (requestToken !== operationToken) {
      resourceType = undefined;
      failedResource = undefined;
      operationToken = requestToken;
    }
    const id = stack.StackId!;
    const now = Date.now();
    const status = stack.StackStatus;
    if (!linked) {
      log(
        `CloudFormation events: https://${region}.console.aws.amazon.com/cloudformation/home?region=${region}#/stacks/events?stackId=${encodeURIComponent(id)}`,
      );
      linked = true;
    }
    if (previousStatus !== status) {
      log(`CloudFormation · ${stack.StackName} · ${status}`);
      previousStatus = status;
      lastActivity = now;
      nextRead = 0;
    }
    if (!denied && now >= nextRead) {
      nextRead = now + 12_000;
      try {
        // Large stacks can fill a page with cancellation events after a
        // resource fails. Look back through that operation for its cause.
        const failing = /ROLLBACK|DELETE_|_FAILED/.test(status ?? "");
        const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(failing ? 15_000 : 4000)]);
        const result = await client.send(new DescribeStackEventsCommand({ StackName: id }), { abortSignal });
        const events = result.StackEvents ?? [];
        let cursor = result.NextToken;
        while (failing && !failedResource && cursor && events.length < 2000 &&
          !events.some(e => e.ResourceStatus?.endsWith("_FAILED") && e.ResourceStatusReason &&
            !/resource (creation|update) cancel(?:l)?ed/i.test(e.ResourceStatusReason) &&
            (!requestToken || e.ClientRequestToken === requestToken))) {
          const page = await client.send(new DescribeStackEventsCommand({ StackName: id, NextToken: cursor }), { abortSignal });
          events.push(...(page.StackEvents ?? []));
          cursor = page.NextToken;
        }
        // On a worker handoff the previous request token is unknown. Its stack operation
        // start time keeps earlier releases out of the log.
        const since = stack.LastUpdatedTime ?? stack.CreationTime;
        for (const event of events.slice().reverse()) {
          if (
            requestToken
              ? event.ClientRequestToken !== requestToken
              : !since || !event.Timestamp || event.Timestamp < since
          )
            continue;
          if (
            !event.EventId ||
            seen.has(event.EventId) ||
            event.ResourceType === "AWS::CloudFormation::Stack"
          )
            continue;
          seen.add(event.EventId);
          resourceType = event.ResourceStatus?.endsWith("_IN_PROGRESS") ? event.ResourceType : undefined;
          const reason = event.ResourceStatusReason ? ` · ${event.ResourceStatusReason}` : "";
          if (event.ResourceStatus?.endsWith("_FAILED") && event.ResourceStatusReason &&
              !/resource (creation|update) cancel(?:l)?ed/i.test(event.ResourceStatusReason)) {
            failedResource ??= `${event.LogicalResourceId} (${event.ResourceType}): ${event.ResourceStatusReason}`;
          }
          log(
            `${event.LogicalResourceId} (${event.ResourceType}) · ${event.ResourceStatus}${reason}`,
          );
          lastActivity = now;
          const distribution = event.PhysicalResourceId;
          if (
            event.ResourceType === "AWS::CloudFront::Distribution" &&
            distribution &&
            !distributions.has(distribution)
          ) {
            log(
              `CloudFront distribution: https://console.aws.amazon.com/cloudfront/v4/home#/distributions/${encodeURIComponent(distribution)}`,
            );
            distributions.add(distribution);
          }
        }
      } catch (error) {
        // diagnostics-ignore: Stack events are optional. The status poll remains authoritative and warns on denied access.
        // Events enrich the stream. DescribeStacks remains authoritative for completion.
        denied =
          error instanceof Error && ["AccessDenied", "AccessDeniedException"].includes(error.name);
        if (denied)
          log(
            "CloudFormation resource events are unavailable to this role. Following the stack status.",
          );
      }
    }
    if (status?.endsWith("_IN_PROGRESS") && now - lastActivity >= 30_000) {
      const elapsed = Math.floor((now - started) / 1000);
      log(
        `CloudFormation · ${status} · ${Math.floor(elapsed / 60)}m ${elapsed % 60}s elapsed ${operation}`,
      );
      lastActivity = now;
    }
    // Routing has one current status instead of a release log. Report only a
    // resource type and elapsed time, never raw stack messages or properties.
    if (onWaiting && status?.endsWith("_IN_PROGRESS") && now - lastReport >= 30_000) {
      await onWaiting(Math.floor((now - started) / 1000), resourceType);
      lastReport = now;
    }
    return failedResource;
  };
}
