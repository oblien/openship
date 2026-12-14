import { CloudFrontClient, CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import {
  ECSClient,
  DescribeServicesCommand,
  ListTaskDefinitionsCommand,
  UpdateServiceCommand,
} from "@aws-sdk/client-ecs";
import {
  LambdaClient,
  ListAliasesCommand,
  ListVersionsByFunctionCommand,
  UpdateAliasCommand,
} from "@aws-sdk/client-lambda";
import { type ProviderImport, ConflictError } from "@repo/core";
import type { ProviderOperation } from "../provider-import";
import type { Config, Request } from "./import-data";
import { LambdaWebClient, UpdateWebFunctionEndpointCommand } from "@aws-sdk/client-lambda-web";
import { pages, usingClient, webEndpoints } from "./import-utils";

// Existing stacks stay externally owned. No create, delete or CloudFormation
// calls here. Each confirmation submits one provider write, with retries off.
export async function awsImportOperations(
  config: Config,
  request: Request,
  link: ProviderImport,
  service?: string,
): Promise<ProviderOperation[]> {
  const writes = { ...config, maxAttempts: 1 };
  if (link.kind === "cloudfront" && link.revision && link.status === "Deployed") {
    return [
      {
        control: { kind: "invalidate", target: link.name, current: "/*" },
        state: link.revision,
        apply: async (_, requestId) =>
          usingClient(new CloudFrontClient(writes), async (client) => {
            await client.send(
              new CreateInvalidationCommand({
                DistributionId: link.id,
                InvalidationBatch: {
                  CallerReference: requestId,
                  Paths: { Quantity: 1, Items: ["/*"] },
                },
              }),
              request,
            );
          }),
      },
    ];
  }
  if (link.kind === "lambda-web") {
    const functionName = link.name;
    const endpoints = await usingClient(new LambdaWebClient(config), (c) =>
      webEndpoints(c, functionName, request),
    );
    return endpoints.flatMap<ProviderOperation>((e) => {
      const { endpointName, endpointArn, revisionWeights } = e;
      const current = revisionWeights?.[0]?.revisionId;
      if (
        !endpointName ||
        !endpointArn ||
        !current ||
        e.state !== "Active" ||
        e.autoDeploymentMode !== "Disabled" ||
        (e.updateStatus && e.updateStatus !== "Successful") ||
        revisionWeights?.length !== 1 ||
        revisionWeights[0]?.weight !== 100
      )
        return [];
      const choices = link.releases.flatMap((v) =>
        v.id !== current && v.detail === "Active" ? [{ id: v.id, detail: v.createdAt }] : [],
      );
      if (!choices.length) return [];
      return [
        {
          control: { kind: "release", target: endpointName, current, choices },
          state: JSON.stringify([endpointArn, e.updatedAt, current]),
          apply: async (value) =>
            usingClient(new LambdaWebClient(writes), async (c) => {
              await c.send(
                new UpdateWebFunctionEndpointCommand({
                  functionName,
                  endpointName,
                  revisionWeights: [{ revisionId: value, weight: 100 }],
                }),
                request,
              );
            }),
        },
      ];
    });
  }
  if (link.kind === "lambda") {
    const FunctionName = link.id;
    return usingClient(new LambdaClient(config), async (client) => {
      const [aliases, versions] = await Promise.all([
        pages(async (Marker) => {
          const d = await client.send(new ListAliasesCommand({ FunctionName, Marker }), request);
          return [d.Aliases, d.NextMarker];
        }),
        pages(async (Marker) => {
          const d = await client.send(
            new ListVersionsByFunctionCommand({ FunctionName, Marker }),
            request,
          );
          return [d.Versions, d.NextMarker];
        }),
      ]);
      const available = versions
        .flatMap((v) =>
          v.Version && /^\d+$/.test(v.Version) && (!v.State || v.State === "Active")
            ? [{ id: v.Version, detail: v.LastModified }]
            : [],
        )
        .reverse();
      return aliases.flatMap<ProviderOperation>((a) => {
        const { Name, FunctionVersion, RevisionId } = a;
        const choices = available.filter((v) => v.id !== FunctionVersion);
        if (
          !Name ||
          !RevisionId ||
          !FunctionVersion ||
          !choices.length ||
          Object.keys(a.RoutingConfig?.AdditionalVersionWeights ?? {}).length
        )
          return [];
        return [
          {
            control: { kind: "release", target: Name, current: FunctionVersion, choices },
            state: RevisionId,
            apply: async (value) =>
              usingClient(new LambdaClient(writes), async (c) => {
                await c.send(
                  new UpdateAliasCommand({
                    FunctionName,
                    Name,
                    RevisionId,
                    FunctionVersion: value,
                  }),
                  request,
                );
              }),
          },
        ];
      });
    });
  }
  if (link.kind !== "ecs") return [];
  const selected = link.ecs?.services.find((s) => s.name === service);
  if (!selected?.createdAt || !selected.revision) return [];
  const cluster = link.id;
  const target = selected.name;
  const ops: ProviderOperation[] = [];
  return usingClient(new ECSClient(config), async (client) => {
    const response = await client.send(
      new DescribeServicesCommand({ cluster, services: [selected.id] }),
      request,
    );
    const s = response.services?.[0];
    if (
      !s ||
      s.status !== "ACTIVE" ||
      s.serviceArn !== selected.id ||
      s.clusterArn !== cluster ||
      s.createdAt?.toISOString() !== selected.createdAt ||
      s.taskDefinition !== selected.revision ||
      s.desiredCount !== selected.desired
    )
      throw new ConflictError("Refresh the ECS service.");
    const primary = s.deployments?.[0];
    const policy = s.deploymentConfiguration;
    if (
      s.schedulingStrategy !== "REPLICA" ||
      s.deploymentController?.type !== "ECS" ||
      (policy?.strategy && policy.strategy !== "ROLLING") ||
      s.deployments?.length !== 1 ||
      !primary?.id ||
      primary.status !== "PRIMARY" ||
      (primary.rolloutState && primary.rolloutState !== "COMPLETED") ||
      s.pendingCount ||
      s.runningCount !== s.desiredCount
    )
      return ops;
    const state = JSON.stringify([
      primary.id,
      s.taskDefinition,
      s.desiredCount,
      policy?.minimumHealthyPercent,
      policy?.maximumPercent,
    ]);
    const update = async (
      change: { desiredCount: number } | { taskDefinition: string } | { forceNewDeployment: true },
    ) =>
      usingClient(new ECSClient(writes), async (c) => {
        await c.send(
          new UpdateServiceCommand({ cluster, service: selected.id, ...change }),
          request,
        );
      });
    ops.push({
      control: { kind: "scale", target, current: String(s.desiredCount) },
      state,
      apply: (value) => update({ desiredCount: Number(value) }),
    });
    // Do not initiate a rollout when the scheduler could stop existing
    // replicas before their replacements are healthy, or has no headroom.
    const count = selected.desired;
    if (
      count &&
      ((policy?.minimumHealthyPercent ?? 0) < 100 ||
        Math.floor((count * (policy?.maximumPercent ?? 0)) / 100) <= count)
    )
      return ops;
    const current = s.taskDefinition!;
    const prefix = current.slice(0, current.lastIndexOf(":") + 1);
    const family = prefix.split("/").pop()?.slice(0, -1);
    if (!family || !/^[a-zA-Z0-9_-]+$/.test(family)) return ops;
    const revision = current.slice(prefix.length);
    if (count)
      ops.push({
        control: { kind: "redeploy", target, current: family + ":" + revision },
        state,
        apply: () => update({ forceNewDeployment: true }),
      });
    const [result] = await Promise.allSettled([
      client.send(
        new ListTaskDefinitionsCommand({
          familyPrefix: family,
          status: "ACTIVE",
          sort: "DESC",
          maxResults: 100,
        }),
        request,
      ),
    ]);
    if (result.status === "fulfilled") {
      const choices = (result.value.taskDefinitionArns ?? []).flatMap((arn) => {
        const version = arn.slice(prefix.length);
        return arn !== current && arn.startsWith(prefix) && /^\d+$/.test(version)
          ? [{ id: version, detail: family + ":" + version }]
          : [];
      });
      if (choices.length)
        ops.push({
          control: { kind: "release", target, current: family + ":" + revision, choices },
          state,
          apply: (value) => update({ taskDefinition: prefix + value }),
        });
    }
    return ops;
  });
}
