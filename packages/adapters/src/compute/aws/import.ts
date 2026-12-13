import {
  CloudFrontClient,
  GetDistributionCommand,
  ListDistributionsCommand,
} from "@aws-sdk/client-cloudfront";
import { ECSClient, ListClustersCommand } from "@aws-sdk/client-ecs";
import {
  LambdaClient,
  ListFunctionsCommand,
  GetFunctionConfigurationCommand,
  GetFunctionUrlConfigCommand,
  ListVersionsByFunctionCommand,
} from "@aws-sdk/client-lambda";
import {
  LambdaWebClient,
  ListWebFunctionsCommand,
  ListWebFunctionRevisionsCommand,
} from "@aws-sdk/client-lambda-web";
import { S3Client, ListBucketsCommand, GetBucketWebsiteCommand } from "@aws-sdk/client-s3";
import { awsImportKinds, mapConcurrent, type ProviderResource } from "@repo/core";
import {
  hostnames,
  inspection,
  variableNames,
  type ProviderImportDriver,
} from "../provider-import";
import { awsAccountAccess, type AwsAccountOptions } from "./account";
import { awsMachineInventory } from "./machine";
import { discoveryMachineRates } from "./public-catalog";

import { pages, usingClient, webEndpoints } from "./import-utils";
import { awsImportOperations } from "./import-operations";
import { inspectCluster } from "./import-ecs";
import { dataInventory, type Config, type Request } from "./import-data";
import { reportFailure, type DiscoveryIndex } from "./discovery/indexing";

export function awsImports(options: AwsAccountOptions): ProviderImportDriver {
  const signal = AbortSignal.timeout(60_000);
  const { config, account } = awsAccountAccess(options, signal);
  const request = { abortSignal: signal };
  return {
    ...driver(config, request, account),
    discovery: {
      async plan() {
        const { discoveryPlan } = await import("./discovery/scan");
        return discoveryPlan(config, request);
      },
      async scan(scope, key) {
        const { scanScope } = await import("./discovery/scan");
        return scanScope(config, request, account, scope, key, (scoped, index) =>
          driver(scoped, request, account, index),
        );
      },
    },
  };
}

function driver(
  config: Config,
  request: Request,
  account: string,
  index?: DiscoveryIndex,
): ProviderImportDriver {
  const region = config.region;
  const resource = (
    id: string | undefined,
    name: string | undefined,
    status?: string,
    detail?: string,
    revision?: string,
  ): ProviderResource => {
    if (!id || !name) throw new Error("Invalid AWS resource identity");
    return { id, name, status: status ?? "Available", detail, revision };
  };
  return {
    account,
    operations: (link, service) => awsImportOperations(config, request, link, service),
    async list(kind) {
      switch (kind) {
        case "cloudfront":
          return usingClient(new CloudFrontClient(config), (c) =>
            pages<ProviderResource>(async (Marker) => {
              const { DistributionList: d } = await c.send(
                new ListDistributionsCommand({ Marker }),
                request,
              );
              if (index) {
                const { recordDistribution } = await import("./discovery/workloads");
                for (const s of d?.Items ?? []) recordDistribution(index, s);
              }
              return [
                d?.Items?.map((s) =>
                  resource(
                    s.Id,
                    s.Aliases?.Items?.[0] ?? s.DomainName,
                    s.Enabled ? s.Status : "Disabled",
                    s.DomainName,
                    s.LastModifiedTime?.toISOString(),
                  ),
                ),
                d?.NextMarker,
              ];
            }),
          );
        case "lambda":
          return usingClient(new LambdaClient(config), (c) =>
            pages<ProviderResource>(async (Marker) => {
              const d = await c.send(new ListFunctionsCommand({ Marker }), request);
              if (index) {
                const { recordFunction } = await import("./discovery/workloads");
                for (const f of d.Functions ?? []) recordFunction(index, f);
              }
              return [
                d.Functions?.map((f) =>
                  resource(
                    f.FunctionArn,
                    f.FunctionName,
                    f.State,
                    f.Runtime ?? f.PackageType,
                    f.RevisionId,
                  ),
                ),
                d.NextMarker,
              ];
            }),
          );
        case "lambda-web":
          return usingClient(new LambdaWebClient(config), (c) =>
            pages<ProviderResource>(async (nextToken) => {
              const d = await c.send(new ListWebFunctionsCommand({ nextToken }), request);
              return [
                d.functions?.map((f) =>
                  resource(
                    f.functionArn,
                    f.functionName,
                    f.state,
                    "Lambda Web",
                    f.updatedAt?.toISOString(),
                  ),
                ),
                d.nextToken,
              ];
            }),
          );
        case "ecs":
          return usingClient(new ECSClient(config), (c) =>
            pages<ProviderResource>(async (nextToken) => {
              const d = await c.send(new ListClustersCommand({ nextToken }), request);
              return [
                d.clusterArns?.map((id) =>
                  resource(id, id.split("/").pop(), "Active", "ECS cluster"),
                ),
                d.nextToken,
              ];
            }),
          );
        case "s3":
          return usingClient(new S3Client(config), async (c) => {
            const buckets = await pages<string>(async (ContinuationToken) => {
              const d = await c.send(
                new ListBucketsCommand({
                  BucketRegion: region,
                  MaxBuckets: 100,
                  ContinuationToken,
                }),
                request,
              );
              return [d.Buckets?.flatMap((b) => (b.Name ? [b.Name] : [])), d.ContinuationToken];
            });
            const sites = await mapConcurrent(buckets, 5, async (Bucket) => {
              try {
                const site = await c.send(
                  new GetBucketWebsiteCommand({ Bucket, ExpectedBucketOwner: account }),
                  request,
                );
                return [
                  resource(Bucket, Bucket, "Configured", site.IndexDocument?.Suffix ?? "Redirect"),
                ];
              } catch (error) {
                if (error instanceof Error && error.name === "NoSuchWebsiteConfiguration")
                  return [];
                if (!index) throw error;
                await index.attempt("S3 websites", async () => {
                  throw error;
                });
                return [];
              }
            });
            return sites.flat();
          });
        case "ec2": {
          const onDemand = new Set<string>();
          const machines = await pages<ProviderResource>(async (cursor) => {
            const d = await awsMachineInventory(config, { cursor }, request, onDemand);
            return [
              d.machines.map((m) => resource(m.id, m.name, "Discovered", m.size)),
              d.nextCursor,
            ];
          });
          if (index && onDemand.size)
            await index.attempt("EC2 prices", async () => {
              const rate = await discoveryMachineRates(request.abortSignal);
              for (const m of machines) {
                if (!m.detail || !onDemand.has(m.id)) continue;
                const hourly = rate(m.detail);
                if (hourly)
                  index.add(kind, m, {
                    monthlyUsd: hourly * 730,
                    aliases: ["arn:aws:ec2:" + region + ":" + account + ":instance/" + m.id],
                  });
              }
            });
          return machines;
        }
        case "rds":
        case "elasticache":
        case "efs": {
          const data = await dataInventory(
            kind,
            config,
            request,
            index
              ? (name, cause) => {
                  // A single RDS / cache operation can fail while its sibling succeeds.
                  // Keep the useful rows, label the failing operation and let the
                  // bounded page retry handle only timeouts, never denied access.
                  const source = awsImportKinds[kind];
                  const previous = index.issues.get(source);
                  if (!previous || previous.reason === "timeout")
                    index.issues.set(source, reportFailure(name, cause));
                }
              : undefined,
          );
          if (index) {
            for (const d of data)
              index.add(kind, d.resource, {
                aliases: [d.arn, ...d.endpoints.map((e) => "dns:" + e)],
              });
          }
          return data.map((d) => d.resource);
        }
        case "worker":
        case "pages":
          throw new Error("Unsupported AWS resource");
        default:
          return (await import("./discovery/inventory")).additionalInventory(
            kind,
            config,
            request,
            account,
            index,
          );
      }
    },
    async inspect(kind, item, selection) {
      const id = encodeURIComponent(item.id);
      const name = encodeURIComponent(item.name);
      const links = {
        cloudfront: `cloudfront/v4/home#/distributions/${id}`,
        ecs: `ecs/v2/clusters/${name}/services?region=${region}`,
        lambda: `lambda/home?region=${region}#/functions/${name}`,
        "lambda-web": `lambda/home?region=${region}#/web-functions/${name}`,
        s3: `s3/buckets/${id}?region=${region}&tab=properties`,
        ec2: `ec2/home?region=${region}#InstanceDetails:instanceId=${id}`,
        rds: `rds/home?region=${region}#database:id=${name}`,
        elasticache: `elasticache/home?region=${region}`,
        efs: `efs/home?region=${region}#/file-systems/${id}`,
        eks: `eks/home?region=${region}#/clusters/${name}`,
        apprunner: `apprunner/home?region=${region}#/services`,
        beanstalk: `elasticbeanstalk/home?region=${region}#/environments`,
        amplify: `amplify/apps/${id}?region=${region}`,
        alb: `ec2/home?region=${region}#LoadBalancers:search=${name}`,
        apigateway: `apigateway/main/apis/${id}/resources?region=${region}`,
        apigatewayv2: `apigateway/main/apis/${id}/routes?region=${region}`,
        schedule: `scheduler/home?region=${region}#schedules`,
        rule: `events/home?region=${region}#/rules`,
        route53: `route53/v2/hostedzones#ListRecordSets/${id}`,
        acm: `acm/home?region=${region}#/certificates/${encodeURIComponent(item.id.split("/").pop()!)}`,
        sqs: `sqs/v3/home?region=${region}#/queues`,
        sns: `sns/v3/home?region=${region}#/topic/${id}`,
        dynamodb: `dynamodbv2/home?region=${region}#table?name=${name}`,
      };
      if (kind === "worker" || kind === "pages") throw new Error("Unsupported AWS resource");
      const view = inspection(item, `https://console.aws.amazon.com/${links[kind]}`);
      if (kind === "cloudfront")
        await usingClient(new CloudFrontClient(config), async (c) => {
          const { Distribution: d, ETag } = await c.send(
            new GetDistributionCommand({ Id: item.id }),
            request,
          );
          if (!d?.DistributionConfig) throw new Error("Missing distribution");
          view.domains = hostnames([...(d.DistributionConfig.Aliases?.Items ?? []), d.DomainName]);
          view.revision = ETag;
          view.components = (d.DistributionConfig.Origins?.Items ?? []).map((o) => ({
            name: o.DomainName!,
            detail: o.S3OriginConfig ? "S3 origin" : o.VpcOriginConfig ? "VPC origin" : "Origin",
          }));
        });
      if (kind === "lambda")
        await usingClient(new LambdaClient(config), async (c) => {
          const FunctionName = item.id;
          const fn = await c.send(new GetFunctionConfigurationCommand({ FunctionName }), request);
          view.status = fn.State ?? item.status;
          view.revision = fn.RevisionId;
          view.variables = variableNames(Object.keys(fn.Environment?.Variables ?? {}));
          view.components.push({
            name: item.name,
            detail: [fn.Runtime ?? fn.PackageType, fn.MemorySize + " MB", fn.Timeout + " s"].join(
              " · ",
            ),
          });
          const [url, versions] = await Promise.allSettled([
            c.send(new GetFunctionUrlConfigCommand({ FunctionName }), request),
            c.send(new ListVersionsByFunctionCommand({ FunctionName, MaxItems: 50 }), request),
          ]);
          if (url.status === "fulfilled" && url.value.FunctionUrl)
            view.domains = hostnames([new URL(url.value.FunctionUrl).hostname]);
          else if (url.status === "rejected" && url.reason?.name !== "ResourceNotFoundException")
            view.warnings.push("The function URL could not be read.");
          if (versions.status === "fulfilled")
            view.releases = (versions.value.Versions ?? [])
              .map((v) => ({ id: v.Version!, createdAt: v.LastModified }))
              .reverse();
          else view.warnings.push("Function versions could not be read.");
        });
      if (kind === "lambda-web")
        await usingClient(new LambdaWebClient(config), async (c) => {
          const functionName = item.name;
          const endpoints = await webEndpoints(c, functionName, request);
          view.domains = hostnames(endpoints.map((e) => e.domainName));
          view.components = endpoints.map((e) => ({
            name: e.endpointName!,
            detail: [e.state, e.authType].join(" · "),
          }));
          const revisions = await pages(async (nextToken) => {
            const d = await c.send(
              new ListWebFunctionRevisionsCommand({ functionName, nextToken }),
              request,
            );
            return [d.revisions, d.nextToken];
          });
          view.releases = revisions.map((r) => ({
            id: r.revisionId!,
            createdAt: r.createdAt?.toISOString(),
            detail: r.state,
          }));
        });
      if (
        kind === "eks" ||
        kind === "apprunner" ||
        kind === "beanstalk" ||
        kind === "amplify" ||
        kind === "schedule"
      )
        await (await import("./discovery/inspect")).inspectApplication(kind, view, config, request);
      if (kind === "ecs") await inspectCluster(view, config, request, selection);
      return view;
    },
  };
}
