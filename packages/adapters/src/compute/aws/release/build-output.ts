import { GetLogEventsCommand, type CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import type { LogsLocation } from "@aws-sdk/client-codebuild";
import { setTimeout as sleep } from "node:timers/promises";

// CodeBuild also logs the generated shell commands. Forward only their actual output.
export const outputPrefix = "[OpenShip] ";

export function codeBuildOutput(
  client: CloudWatchLogsClient,
  logGroup: string,
  log: (message: string) => void,
) {
  let cursor: string | undefined;
  let reading = false;
  let consoleUrl: string | undefined;
  let denied = false;
  let warned = false;
  let failedReads = 0;
  return async (location: LogsLocation | undefined, terminal: boolean, signal: AbortSignal) => {
    const stream = location?.streamName;
    if (denied) return;
    if (!stream || (location.groupName && location.groupName !== logGroup)) {
      if (terminal && !warned) {
        log("CodeBuild finished without reporting a stream in the project's CloudWatch log group.");
        warned = true;
      }
      return;
    }
    if (!consoleUrl) {
      const region = await client.config.region();
      const segment = (name: string) =>
        encodeURIComponent(encodeURIComponent(name)).replaceAll("%", "$");
      consoleUrl = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#logsV2:log-groups/log-group/${segment(logGroup)}/log-events/${segment(stream)}`;
    }
    // Keep log reading bounded so checkout, cancellation and publishing can always progress.
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(terminal ? 6000 : 2500)]);
    try {
      let finalCheck = false;
      for (let page = 0; page < (terminal ? 20 : 3); page++) {
        const result = await client.send(
          new GetLogEventsCommand({
            logGroupName: logGroup,
            logStreamName: stream,
            startFromHead: true,
            nextToken: cursor,
            limit: 500,
          }),
          { abortSignal: readSignal },
        );
        failedReads = 0;
        if (!reading) {
          reading = true;
          log("Streaming CodeBuild output from CloudWatch");
        }
        for (const event of result.events ?? []) {
          for (const line of event.message?.split(/\r?\n/) ?? []) {
            if (line.startsWith(outputPrefix)) log(line.slice(outputPrefix.length));
          }
        }
        // An empty page can still advance the cursor.
        if (!result.nextForwardToken || result.nextForwardToken === cursor) {
          // CodeBuild can report completion before CloudWatch delivers the last command output.
          if (!terminal || finalCheck || !result.nextForwardToken) return;
          finalCheck = true;
          await sleep(1200, undefined, { signal: readSignal });
          continue;
        }
        cursor = result.nextForwardToken;
      }
      if (terminal) log("More build output in CloudWatch: " + consoleUrl);
    } catch (error) {
      // diagnostics-ignore: CloudWatch may not have a stream yet. Report sustained failures through the build log.
      signal.throwIfAborted();
      const name = error instanceof Error ? error.name : "";
      if (name === "ResourceNotFoundException" && !terminal) return; // Stream creation is asynchronous.
      denied = name === "AccessDeniedException" || name === "AccessDenied";
      failedReads++;
      if (denied || (!warned && (terminal || failedReads >= 3))) {
        log(
          denied
            ? "For live build output, grant the connected AWS role logs:GetLogEvents on the build log group."
            : "Could not read build output from CloudWatch. The build status is still available from CodeBuild.",
        );
        log("Open the build log in CloudWatch: " + consoleUrl);
        warned = true;
      }
    }
  };
}
