import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudFrontClient, UpdateDistributionCommand } from "@aws-sdk/client-cloudfront";
import {
  GetWebFunctionCommand,
  GetWebFunctionEndpointCommand,
  LambdaWebClient,
  type GetWebFunctionEndpointResponse,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateWebFunctionEndpointCommand,
} from "@aws-sdk/client-lambda-web";
import { AppError, isCloudFrontRelease } from "@repo/core";
import type { DeliveryTopology } from "@repo/contracts";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { awsReleaseName } from "./remove";
import { ownedWebFunctionTags } from "./lambda";
import { readSiteDistribution } from "./domains";
import { poll, publishedSiteStack } from "./stacks";

type Release = { project: string; kind: "static" | "node"; url: string };
type Site = Awaited<ReturnType<typeof readSiteDistribution>>;
const mismatch = () =>
  new AppError(
    "The live hosting resources do not match this project's release.",
    409,
    "HOSTING_RELEASE_MISMATCH",
  );

export function distributionTopology(site: Site, lambdaDomain?: string): DeliveryTopology {
  const graph: DeliveryTopology = {
    nodes: [
      {
        id: "distribution",
        name: "Amazon CloudFront",
        description: site.domain,
        service: "cloudfront",
        state: site.pending ? "pending" : site.config.Enabled ? "configured" : "disabled",
        column: 1,
      },
    ],
    routes: [],
    warnings: [],
  };
  const behaviors = [
    { id: site.config.DefaultCacheBehavior?.TargetOriginId, path: "Default route" },
    ...(site.config.CacheBehaviors?.Items ?? []).map((b) => ({
      id: b.TargetOriginId,
      path: b.PathPattern,
    })),
  ];
  for (const origin of site.config.Origins?.Items ?? []) {
    if (!origin.Id || !origin.DomainName) continue;
    const routes = behaviors.filter((b) => b.id === origin.Id);
    if (!routes.length) continue;
    const service = origin.S3OriginConfig
      ? "s3"
      : origin.DomainName === lambdaDomain
        ? "lambda"
        : "origin";
    const id = "origin:" + origin.Id;
    graph.nodes.push({
      id,
      service,
      name: service === "s3" ? "Amazon S3" : service === "lambda" ? "AWS Lambda" : "Custom origin",
      description: origin.DomainName,
      state: "configured",
      column: 2,
    });
    for (const route of routes)
      graph.routes.push({ source: "distribution", target: id, label: route.path ?? "Route" });
  }
  return graph;
}

async function setEndpointAccess(
  client: LambdaWebClient,
  resource: string,
  functionName: string,
  endpointName: string,
  endpoint: GetWebFunctionEndpointResponse,
  tags: Record<string, string>,
  enabled: boolean,
  signal: AbortSignal,
) {
  const opts = { abortSignal: signal };
  const input = { functionName, endpointName };
  if (!endpoint.domainName || !endpoint.authType) throw mismatch();
  const key = "openship:paused-" + endpointName;
  const marked = tags[key] === endpoint.domainName;
  if (enabled && !marked) {
    if (endpoint.authType !== "ApplicationManaged")
      throw new AppError(
        "This Lambda endpoint has its own access restriction. Review it in AWS before resuming.",
        409,
      );
    return;
  }
  if (!enabled && !marked && endpoint.authType === "IamAuth") return;
  if (!enabled && !marked)
    await client.send(
      new TagResourceCommand({ resource, tags: { [key]: endpoint.domainName } }),
      opts,
    );
  const authType = enabled ? "ApplicationManaged" : "IamAuth";
  const waitForEndpoint = () =>
    poll(async () => {
      const result = await client.send(new GetWebFunctionEndpointCommand(input), opts);
      if (result.domainName !== endpoint.domainName) throw mismatch();
      if (result.state === "Failed" || result.updateStatus === "Failed")
        throw new AppError(
          result.updateStatusReason ||
            result.stateReason ||
            "Lambda could not update endpoint access.",
          502,
        );
      if (result.state === "Active" && result.updateStatus !== "InProgress") return result;
    }, signal);
  const current =
    endpoint.updateStatus === "InProgress" || endpoint.state !== "Active"
      ? await waitForEndpoint()
      : endpoint;
  if (current.authType !== authType || current.updateStatus === "Failed") {
    await client.send(new UpdateWebFunctionEndpointCommand({ ...input, authType }), opts);
    await poll(async () => (await waitForEndpoint()).authType === authType || undefined, signal);
  }
  if (enabled) await client.send(new UntagResourceCommand({ resource, tagKeys: [key] }), opts);
}

/** Resolve the tagged project resources and the published hostname before reading or changing traffic. */
export function awsReleaseDelivery(options: AwsAccountOptions) {
  async function access(release: Release, enabled?: boolean) {
    const { config } = awsAccountAccess(options);
    const stacks = new CloudFormationClient(config);
    const edge = new CloudFrontClient({ ...config, region: "us-east-1" });
    const lambda = new LambdaWebClient(config);
    const signal = AbortSignal.timeout(enabled === undefined ? 25_000 : 90_000);
    const opts = { abortSignal: signal };
    const functionName = awsReleaseName(options, release.project);
    try {
      const hostname = new URL(release.url).hostname;
      let site: Site | undefined;
      if (isCloudFrontRelease(release.url)) {
        const stack = await publishedSiteStack(
          stacks,
          functionName,
          release.project,
          hostname,
          signal,
        );
        if (enabled !== undefined && stack.StackStatus?.endsWith("_IN_PROGRESS"))
          throw new AppError("The hosting stack is updating. Retry after it finishes.", 409);
        site = await readSiteDistribution(stacks, edge, stack, signal);
      } else if (release.kind !== "node") throw mismatch();

      let lambdaDomain: string | undefined;
      let endpointPending = false;
      let functionState: DeliveryTopology["nodes"][number]["state"] = "configured";
      if (release.kind === "node") {
        const fn = await lambda.send(new GetWebFunctionCommand({ functionName }), opts);
        if (!fn.functionArn) throw mismatch();
        const resource = fn.functionArn;
        const tags = await ownedWebFunctionTags(lambda, resource, release.project, signal);
        const endpoints = await Promise.all(
          (["live", "pages"] as const).map(async (endpointName) => {
            try {
              const endpoint = await lambda.send(
                new GetWebFunctionEndpointCommand({ functionName, endpointName }),
                opts,
              );
              return { endpointName, endpoint };
            } catch (error) {
              if (error instanceof Error && error.name === "ResourceNotFoundException") return;
              throw error;
            }
          }),
        );
        const active = endpoints.find(
          (row) =>
            row?.endpoint.domainName &&
            (site
              ? site.config.Origins?.Items?.some((o) => o.DomainName === row.endpoint.domainName)
              : row.endpoint.domainName === hostname),
        );
        if (!active) throw mismatch();
        lambdaDomain = active.endpoint.domainName;
        if (active.endpoint.state === "Failed" || active.endpoint.updateStatus === "Failed")
          functionState = "failed";
        else if (
          active.endpoint.state !== "Active" ||
          active.endpoint.updateStatus === "InProgress"
        )
          functionState = "pending";
        else if (active.endpoint.authType === "IamAuth")
          functionState =
            tags["openship:paused-" + active.endpointName] === lambdaDomain
              ? "disabled"
              : "restricted";
        for (const row of endpoints) {
          if (!row) continue;
          const { endpoint, endpointName } = row;
          endpointPending ||=
            endpoint.updateStatus === "InProgress" || endpoint.state === "Pending";
          if (enabled === undefined) continue;
          // Restore only endpoints restricted by this project. Unrelated private endpoints stay private.
          if (row !== active && enabled && !tags["openship:paused-" + endpointName]) continue;
          await setEndpointAccess(
            lambda,
            resource,
            functionName,
            endpointName,
            endpoint,
            tags,
            enabled,
            signal,
          );
        }
      }
      const changed = enabled !== undefined && site?.config.Enabled !== enabled;
      if (changed && site)
        await edge.send(
          new UpdateDistributionCommand({
            Id: site.id,
            IfMatch: site.revision,
            DistributionConfig: { ...site.config, Enabled: enabled! },
          }),
          opts,
        );
      const topology: DeliveryTopology = site
        ? distributionTopology(site, lambdaDomain)
        : {
            nodes: [
              {
                id: "function",
                name: "AWS Lambda",
                service: "lambda",
                description: hostname,
                state: "configured",
                column: 1,
              },
            ],
            routes: [],
            warnings: [],
          };
      for (const node of topology.nodes) if (node.service === "lambda") node.state = functionState;
      return {
        topology,
        domain: hostname,
        aliases: site?.config.Aliases?.Items ?? [],
        pending: !!(
          site?.pending ||
          (site && changed) ||
          (enabled === undefined && endpointPending)
        ),
      };
    } finally {
      lambda.destroy();
      edge.destroy();
      stacks.destroy();
    }
  }
  return {
    inspect: (release: Release) => access(release),
    setEnabled: async (release: Release, enabled: boolean) => ({
      pending: (await access(release, enabled)).pending,
    }),
  };
}
